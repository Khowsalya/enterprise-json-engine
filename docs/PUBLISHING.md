# Publishing

The freeze tarball is for offline verification and carries `private: true`. Keep the repository and that artifact private through owner review. Review the final audit, confirm the MIT copyright notice and resolve any release blockers before approving publication.

After explicit approval, extract the verified source ZIP to a separate publication directory and open PowerShell there. Verify the npm account, existing package ownership and version availability. If the name already exists, confirm the account has publishing rights and the target version is available. A registry 404 can depend on visibility and credentials.

```powershell
npm whoami --registry https://registry.npmjs.org/
npm view enterprise-json-engine versions dist-tags --json --registry https://registry.npmjs.org/
npm owner ls enterprise-json-engine --registry https://registry.npmjs.org/
```

In that separate publication directory, remove the private flag with approval. Review the dry-run manifest against the frozen tarball. The metadata change produces a new archive digest. Publish from the extracted source so the `prepublishOnly` test gate has access to the test suite.

```powershell
$env:EJE_RUN_LIVE = '0'
$env:EJE_TEST_COMPETITORS = '0'
$env:EJE_TEST_11C_RUNTIMES = '0'
npm pkg delete private
npm test
npm pack --dry-run --json
npm publish --tag beta --access public --registry https://registry.npmjs.org/
```

After publication, verify the beta tag and install the exact version in a clean consumer.

```powershell
npm view enterprise-json-engine@beta version --registry https://registry.npmjs.org/
$consumer = New-Item -ItemType Directory -Path (Join-Path ([System.IO.Path]::GetTempPath()) ('eje-beta-' + [guid]::NewGuid()))
Push-Location $consumer.FullName
npm init -y
npm install --save-exact --ignore-scripts enterprise-json-engine@0.3.0-beta.1 --registry https://registry.npmjs.org/
node --input-type=module -e "import { executePlan } from 'enterprise-json-engine/core'; if (executePlan([1, 2], { op: 'count', path: 'data' }) !== 2) process.exit(1); console.log('enterprise-json-engine 0.3.0-beta.1 smoke passed');"
Pop-Location
```
