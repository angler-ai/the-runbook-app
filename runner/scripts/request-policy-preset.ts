// Prints a maintained request policy preset as JSON, ready to review and
// bind as a connection's `request_policy`.
//   node --conditions=development scripts/request-policy-preset.ts NAME '{"option": "value"}'
//   npm run --silent request-policy-preset -- slack-thread-reply '{"channels": ["C0123"]}'
// Presets and their options: site/src/content/docs/runner/request-policy-presets.mdx.
import { REQUEST_POLICY_PRESETS, requestPolicyPreset } from '../packages/shared/src/request-policy-presets.ts';

const [name, options = '{}'] = process.argv.slice(2);
if (!name) {
  console.error(`usage: request-policy-preset NAME [OPTIONS_JSON]\npresets: ${Object.keys(REQUEST_POLICY_PRESETS).join(', ')}`);
  process.exit(2);
}
try {
  console.log(JSON.stringify(requestPolicyPreset(name, JSON.parse(options)), null, 2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
