import http from 'k6/http';
import { check, sleep } from 'k6';

export const options = {
  vus: 1,
  duration: '30s',
  summaryTrendStats: ['avg', 'med', 'p(95)', 'p(99)', 'max'],
  thresholds: {
    checks: ['rate==1'],
    http_req_failed: ['rate<0.01'],
  },
};

// One virtual user's request, repeated by k6 for the whole test.
export default function () {
  const response = http.get('http://localhost:3000/api/v1/search/locations?q=Delhi', {
    timeout: '10s',
  });

  let hasSuggestions = false;
  try {
    const body = response.json();
    hasSuggestions = Array.isArray(body.data) && body.data.length > 0;
  } catch {}

  check(response, {
    'status is 200': (r) => r.status === 200,
    'suggestions returned': () => hasSuggestions,
  });

  sleep(1);
}
