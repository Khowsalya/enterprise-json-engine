import { isResourceLimitError, publicCall, QueryError } from './core/query-error.js';
import { isTokenCount, ResourceBudget } from './core/budget.js';
import { readResponseText } from './platform/web.js';
const transient = new Set([408,429,500,502,503,504]);
const endpoints={openai:'https://api.openai.com/v1',groq:'https://api.groq.com/openai/v1',deepseek:'https://api.deepseek.com/v1',ollama:'http://localhost:11434'};
const envKeys={gemini:'GEMINI_API_KEY',openai:'OPENAI_API_KEY',groq:'GROQ_API_KEY',deepseek:'DEEPSEEK_API_KEY'};
const outputParameters = new Set(['max_tokens', 'max_completion_tokens']);
const geminiRefusalReasons = new Set(['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII']);
function failureCode(error, status, timeout, signal, requested, started) {
  if (signal?.aborted) return 'QUERY_CANCELLED';
  if (isResourceLimitError(error)) return error.code;
  if (timeout?.aborted || status === 408 || error?.name === 'TimeoutError') return 'PROVIDER_TIMEOUT';
  if (status === 429) return 'PROVIDER_RATE_LIMITED';
  if (requested && (!status || started) && ['TypeError', 'AbortError'].includes(error?.name)) {
    return 'PROVIDER_NETWORK_ERROR';
  }
  return 'PROVIDER_UNAVAILABLE';
}

function createProviderAdapterInternal(options={}) {
  if (options.maxOutputTokens !== undefined && (!isTokenCount(options.maxOutputTokens) || options.maxOutputTokens === 0)) {
    throw new QueryError('INVALID_OPTION', 'Invalid output token limit');
  }
  const targets=[options,...(options.fallbackModel?[{...options,model:options.fallbackModel}]:[]),...(options.fallbacks??[])];
  const configs=targets.map(t=>{
    const provider=t.provider??'gemini';
    if(!['gemini','openai','groq','deepseek','openai-compatible','ollama'].includes(provider))throw new QueryError('INVALID_OPTION', 'Unsupported provider');
    const model=t.model??process.env[provider.toUpperCase()+'_MODEL'];
    const apiKey=t.apiKey??process.env[envKeys[provider]??''];
    const baseURL=t.baseURL??endpoints[provider];
    const outputTokenParameter = t.outputTokenParameter ??
      (provider === 'openai' || provider === 'groq' ? 'max_completion_tokens' : 'max_tokens');
    if (!outputParameters.has(outputTokenParameter) || (t.jsonMode !== undefined && typeof t.jsonMode !== 'boolean')) {
      throw new QueryError('INVALID_OPTION', 'Invalid provider response configuration');
    }
    if(apiKey&&endpoints[provider]&&t.baseURL&&new URL(t.baseURL).origin!==new URL(endpoints[provider]).origin&&!(options.trustedProviderOrigins??[]).includes(new URL(t.baseURL).origin))throw new QueryError('INVALID_OPTION', 'Untrusted provider origin');
    if(typeof model !== 'string' || !model.trim() || (provider==='gemini'&&!apiKey)|| (provider!=='gemini'&&!baseURL))throw new QueryError('INVALID_OPTION', 'Provider model, endpoint or credentials missing');
    if(['openai','groq','deepseek'].includes(provider)&&!apiKey)throw new QueryError('INVALID_OPTION', 'Provider API key required');
    if(baseURL){const u=new URL(baseURL);if(u.username||u.password||u.search||u.hash||!(u.protocol==='https:'||(u.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(u.hostname))))throw new QueryError('INVALID_OPTION', 'Use HTTPS or loopback HTTP endpoint');}
    return {...t,provider,model,apiKey,baseURL,outputTokenParameter};
  });
  return publicCall(async (prompt,report=()=>{},context)=>{
    const budget = options.budget ?? (options.aiBudget && new ResourceBudget({ countTokens: options.countTokens, ...options.aiBudget }));
    const maxOutputTokens = Math.min(options.maxOutputTokens ?? Infinity, budget?.maxOutputTokensPerCall ?? Infinity);
    const boundedOutput = Number.isFinite(maxOutputTokens);
    let last;
    for(const c of configs){
      for(let i=0;i<=(options.maxRetries??2);i++){
        if(options.signal?.aborted)throw new QueryError('QUERY_CANCELLED');
        context?.checkPlanningAccess?.();
        const priorInput = budget?.input;
        const remaining=budget?.reserve(prompt,c.pricing,maxOutputTokens);
        const started=performance.now();let status,usage,timeout,requested=false,reading=false,refused=false;
        const providerTimeMs=options.timeoutMs??30000;
        try{
          const headers={'Content-Type':'application/json'};let url,body;
          if(c.provider==='gemini'){
            url=`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(c.model.replace(/^models\//,''))}:generateContent`;
            headers['x-goog-api-key']=c.apiKey;body={contents:[{parts:[{text:prompt}]}],generationConfig:{temperature:0,responseMimeType:'application/json',...(boundedOutput?{maxOutputTokens}:{})}};
          }else if(c.provider==='ollama'){
            url=c.baseURL.replace(/\/$/,'')+'/api/chat';body={model:c.model,messages:[{role:'user',content:prompt}],stream:false,format:'json',options:{temperature:0,...(boundedOutput?{num_predict:maxOutputTokens}:{})}};
          }else{
            url=c.baseURL.replace(/\/$/,'')+'/chat/completions';
            body = { model: c.model, messages: [{ role: 'user', content: prompt }],
              ...(c.jsonMode === false ? {} : { response_format: { type: 'json_object' } }),
              ...(boundedOutput ? { [c.outputTokenParameter]: maxOutputTokens } : {}) };
          }
          if(c.provider!=='gemini'&&c.apiKey)headers.Authorization=`Bearer ${c.apiKey}`;
          timeout=AbortSignal.timeout(Math.min(providerTimeMs,remaining??Infinity));
          const signal=options.signal?AbortSignal.any([options.signal,timeout]):timeout;
          signal.throwIfAborted();
          context?.onHttpAttempt?.();
          requested=true;
          const r=await (options.fetchImpl??fetch)(url,{method:'POST',headers,body:JSON.stringify(body),redirect:'error',signal});status=r.status;
          signal.throwIfAborted();
          if(!r.ok)throw Object.assign(Error('Provider HTTP '+status),{status});
          reading=true;
          const d = r.body ? JSON.parse(await readResponseText(r, options.maxProviderResponseBytes ?? 262144)) : await r.json();
          let text;
          reading=false;
          signal.throwIfAborted();
          if(c.provider==='gemini'){
            const candidate = d.candidates?.[0];
            text = candidate?.content?.parts?.filter(p=>!p.thought).map(p=>p.text??'').join('');
            refused = geminiRefusalReasons.has(candidate?.finishReason) ||
              (d.promptFeedback?.blockReason && d.promptFeedback.blockReason !== 'BLOCK_REASON_UNSPECIFIED');
            usage=[d.usageMetadata?.promptTokenCount,geminiOutputTokens(d.usageMetadata)];
          }
          else if(c.provider==='ollama'){text=d.message?.content;usage=[d.prompt_eval_count,d.eval_count];}
          else{
            const choice = d.choices?.[0];
            text = choice?.message?.content;
            refused = Boolean(choice?.message?.refusal) || choice?.finish_reason === 'content_filter';
            usage=[d.usage?.prompt_tokens,d.usage?.completion_tokens];
          }
          budget?.recordInput(usage[0], priorInput, c.pricing);
          budget?.recordOutput(usage[1], maxOutputTokens);
          if (isTokenCount(usage[1]) && usage[1] > maxOutputTokens) throw new QueryError('TOKEN_BUDGET_EXCEEDED');
          if (refused) throw new QueryError('PROVIDER_UNAVAILABLE');
          if(typeof text!=='string'||!text.trim())throw new QueryError('PROVIDER_UNAVAILABLE', 'Empty provider response');
          report(event(c,started,status,usage));return text;
        }catch(e){
          const code=failureCode(e,status,timeout,options.signal,requested,reading);
          if(requested)report(event(c,started,status,usage,code));
          if(options.signal?.aborted)throw new QueryError('QUERY_CANCELLED');
          if(isResourceLimitError(e))throw e;
          if(timeout?.aborted && remaining<=providerTimeMs)throw new QueryError('PLANNING_TIMEOUT');
          last=new QueryError(code);
          if(refused||[401,403].includes(status))throw last;
          const retry=transient.has(status)||['PROVIDER_TIMEOUT','PROVIDER_NETWORK_ERROR'].includes(code);
          if(!retry||i===(options.maxRetries??2))break;
          await backoff(Math.min(10000,(options.retryDelayMs??500)*2**i*(0.5+Math.random()),budget?.remaining()??Infinity),options.signal);
        }
      }
    }
    throw last;
  }, 'PROVIDER_UNAVAILABLE');
}
function geminiOutputTokens(metadata) {
  const { candidatesTokenCount, thoughtsTokenCount } = metadata ?? {};
  if (candidatesTokenCount === undefined && thoughtsTokenCount === undefined) return null;
  if (candidatesTokenCount !== undefined && !isTokenCount(candidatesTokenCount) ||
      thoughtsTokenCount !== undefined && !isTokenCount(thoughtsTokenCount)) return null;
  return (candidatesTokenCount ?? 0) + (thoughtsTokenCount ?? 0);
}
function event(c,start,status,usage,failureCode){const [inputTokens,outputTokens]=usage??[];const valid=n=>Number.isFinite(n)&&n>=0;const rates=c.pricing;return {provider:c.provider,model:c.model,status,ok:failureCode===undefined,...(failureCode&&{failureCode}),elapsedMs:performance.now()-start,inputTokens:isTokenCount(inputTokens)?inputTokens:null,outputTokens:isTokenCount(outputTokens)?outputTokens:null,estimatedCostUSD:isTokenCount(inputTokens)&&isTokenCount(outputTokens)&&valid(rates?.inputPerMillion)&&valid(rates?.outputPerMillion)?(inputTokens*rates.inputPerMillion+outputTokens*rates.outputPerMillion)/1e6:null};}
export const createGeminiAdapter=o=>createProviderAdapter({...o,provider:'gemini'});
export const createOpenAICompatibleAdapter=o=>createProviderAdapter({...o,provider:o?.provider??'openai'});
export const createOllamaAdapter=o=>createProviderAdapter({...o,provider:'ollama'});

function backoff(delay, signal) {
  if (signal?.aborted) return Promise.reject(new QueryError('QUERY_CANCELLED'));
  return new Promise((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(new QueryError('QUERY_CANCELLED')); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(); }, delay);
    signal?.addEventListener('abort', abort, { once: true });
  });
}
export const createProviderAdapter = publicCall(createProviderAdapterInternal, 'INVALID_OPTION');
