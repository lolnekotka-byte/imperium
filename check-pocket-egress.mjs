import { createPocketTransport } from './pocket-transport.mjs';
const transport = createPocketTransport({ ...process.env, POCKET_API_HOSTS: 'api.ipify.org' });
try {
  const response = await transport.request('https://api.ipify.org?format=json');
  if (!response.ok) throw new Error('IP verification endpoint returned an error.');
  const { ip } = await response.json();
  const expected = new URL(process.env.POCKET_PROXY_URL).hostname;
  if (ip !== expected) throw new Error('Egress IP differs from gateway IPv4; check VPS routing before whitelisting.');
  console.log(`Verified outgoing IPv4: ${ip}`);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally { transport.close(); }
