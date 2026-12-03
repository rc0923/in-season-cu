/**
 * isc-cron — starts the cup bot on time.
 *
 * GitHub delays scheduled workflows by hours and drops many of them, so this
 * worker's Cron Trigger asks GitHub to run "Update Cup State" instead. A
 * workflow_dispatch request starts within seconds. The workflow's own schedule
 * stays as a backup, and its concurrency group keeps the two from colliding.
 *
 * GITHUB_TOKEN is a secret: a fine-grained token for this one repository with
 * "Actions: read and write" and nothing else.
 */

export default {
  async scheduled(controller, env) {
    const url = `${env.GITHUB_API}/repos/${env.REPO}/actions/workflows/${env.WORKFLOW}/dispatches`;
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.GITHUB_TOKEN}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'isc-cron',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ ref: 'main' }),
    });
    // 204 means the run was queued. Anything else is thrown so the failure
    // shows as an error on the trigger in the Cloudflare dashboard.
    if (res.status !== 204) {
      throw new Error(`dispatch failed: ${res.status} ${(await res.text()).slice(0, 300)}`);
    }
    console.log(`dispatched ${env.WORKFLOW} (cron ${controller.cron})`);
  },
};
