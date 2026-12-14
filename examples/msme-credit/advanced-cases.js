export const applicants = [
  {
    id: 1,
    businessType: 'Manufacturing',
    turnover: 2500000,
    loanAmount: 500000,
    cibilScore: 750,
    status: 'Approved'
  },
  {
    id: 2,
    businessType: 'Retail',
    turnover: 1200000,
    loanAmount: 300000,
    cibilScore: 620,
    status: 'Rejected'
  },
  {
    id: 3,
    businessType: 'Manufacturing',
    turnover: 4000000,
    loanAmount: 800000,
    cibilScore: 780,
    status: 'Approved'
  },
  {
    id: 4,
    businessType: 'Services',
    turnover: 1800000,
    loanAmount: 400000,
    cibilScore: 690,
    status: 'Pending'
  },
  {
    id: 5,
    businessType: 'Retail',
    turnover: 1500000,
    loanAmount: 250000,
    cibilScore: 710,
    status: 'Approved'
  }
];

// Normalize grouped results for comparison
function normalizeGroups(rows, field) {
  return Object.fromEntries(
    rows.map(row => [
      row.businessType,
      row[field]
    ])
  );
}

export const cases = [
  {
    name: 'GroupBy + Sum',
    plan: { version: 2, pipeline: [{ op: 'groupBy', field: 'businessType', aggregations: [{ op: 'sum', field: 'loanAmount', as: 'total' }] }] },
    question:
      'Calculate the sum of loanAmount by businessType. ' +
      'Name the aggregated field total.',
    expected: {
      Manufacturing: 1300000,
      Retail: 550000,
      Services: 400000
    },
    normalize: value =>
      normalizeGroups(value, 'total')
  },
  {
    name: 'TopK',
    plan: { version: 2, pipeline: [{ op: 'topK', field: 'turnover', value: 3 }] },
    question:
      'Return the top 3 applicants by turnover ' +
      'in descending order.',
    expected: [3, 1, 4],
    normalize: value =>
      value.map(row => row.id)
  },
  {
    name: 'GroupBy + Average',
    plan: { version: 2, pipeline: [{ op: 'groupBy', field: 'businessType', aggregations: [{ op: 'avg', field: 'cibilScore', as: 'average' }] }] },
    question:
      'Calculate the average cibilScore by businessType. ' +
      'Name the aggregated field average.',
    expected: {
      Manufacturing: 765,
      Retail: 665,
      Services: 690
    },
    normalize: value =>
      normalizeGroups(value, 'average')
  },
  {
    name: 'Filter + GroupBy + Sum',
    plan: { version: 2, pipeline: [
      { op: 'filter', field: 'status', operator: 'eq', value: 'Approved' },
      { op: 'groupBy', field: 'businessType', aggregations: [{ op: 'sum', field: 'loanAmount', as: 'total' }] }
    ] },
    question:
      'For applicants with status Approved, ' +
      'calculate the sum of loanAmount by businessType. ' +
      'Name the aggregated field total.',
    expected: {
      Manufacturing: 1300000,
      Retail: 250000
    },
    normalize: value =>
      normalizeGroups(value, 'total')
  },
  {
    name: 'Maximum',
    plan: { version: 2, pipeline: [{ op: 'max', field: 'loanAmount' }] },
    question:
      'What is the maximum loanAmount?',
    expected: 800000,
    normalize: value => value
  },
  {
    name: 'Distinct',
    plan: { version: 2, pipeline: [{ op: 'select', fields: ['businessType'] }, { op: 'distinct', field: 'businessType' }] },
    question:
      'Return distinct businessType values ' +
      'as records containing businessType.',
    expected: [
      'Manufacturing',
      'Retail',
      'Services'
    ],
    normalize: value =>
      value.map(row => row.businessType).sort()
  },
  {
    name: 'GroupBy + Sum + TopK',
    plan: { version: 2, pipeline: [
      { op: 'groupBy', field: 'businessType', aggregations: [{ op: 'sum', field: 'loanAmount', as: 'total' }] },
      { op: 'sort', field: 'total', direction: 'desc' },
      { op: 'limit', value: 2 },
      { op: 'select', fields: ['businessType', 'total'] }
    ] },
    question:
      'Find the top 2 business types by total loanAmount. ' +
      'Name the aggregated field total. ' +
      'Return them in descending order of total.',
    expected: [
      { businessType: 'Manufacturing', total: 1300000 },
      { businessType: 'Retail', total: 550000 }
    ],
    normalize: value =>
      value.map(row => ({
        businessType: row.businessType,
        total: row.total
      }))
  }
];
