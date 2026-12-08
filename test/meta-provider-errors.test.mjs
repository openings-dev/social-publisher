import assert from 'node:assert/strict';
import test from 'node:test';
import { fetchJson } from '../src/shared/http.mjs';
import { publishImageToInstagram } from '../src/modules/networks/instagram-client.mjs';
import { publishToThreads } from '../src/modules/networks/threads-client.mjs';
import { formatSocialPost } from '../src/modules/render/format-job.mjs';

const job = { id: 'gh_0123456789abcdef01234567', title: 'Engineer', sourceId: 'example/jobs#1',
  url: 'https://github.com/example/jobs/issues/1', description: 'Build software', repository: 'example/jobs' };
const post = formatSocialPost(job);
const expired = () => Response.json({ error: { code: 190, error_subcode: 463,
  message: 'private-token private-account', fbtrace_id: 'private-trace' } }, { status: 400 });

test('HTTP errors retain numeric diagnostics without provider messages or credentials', async () => {
  await assert.rejects(fetchJson('https://example.test', { fetchImpl: async () => expired() }), error => {
    assert.deepEqual(error.diagnostic, { httpStatus: 400, providerCode: 190, providerSubcode: 463 });
    assert.doesNotMatch(JSON.stringify(error) + error.message, /private-/u);
    return true;
  });
});

test('expired Meta credentials never create a post and are distinguishable from duplicate ambiguity', async () => {
  for (const provider of ['instagram', 'threads']) {
    const calls = [];
    const fetchImpl = async (url, options) => { calls.push(options.method); return expired(); };
    const action = provider === 'instagram'
      ? publishImageToInstagram({ job, post, imageUrl: 'https://media.openings.dev/image.jpg',
        accessToken: 'private-token', userId: '123', apiVersion: 'v23.0', fetchImpl })
      : publishToThreads({ job, post, accessToken: 'private-token', fetchImpl });
    await assert.rejects(action, error => {
      assert.equal(error.code, `${provider}_authentication`);
      assert.deepEqual(error.diagnostic, { httpStatus: 400, providerCode: 190, providerSubcode: 463 });
      assert.doesNotMatch(JSON.stringify(error) + error.message, /private-/u);
      return true;
    });
    assert.deepEqual(calls, ['GET']);
  }
});
