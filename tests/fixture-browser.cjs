// Local fixtures never need a visible browser. CI exercises the full window lifecycle.
const headed = process.env.WECHAT_DOT_TEST_HEADED === '1' || process.env.GITHUB_ACTIONS === 'true';
function fixtureArguments(args, visible = headed) {
  return visible ? [...args] : [...args, '--headless=new', '--window-size=1200,850'];
}
module.exports = { fixtureArguments, headed };
