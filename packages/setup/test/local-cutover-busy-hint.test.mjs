// Codex keeps a background program open for a short time after its last conversation.
// Someone who runs the upgrade right then is refused once, so each refusal says to wait.
import assert from 'node:assert/strict';
import test from 'node:test';
import { message } from '../lib/messages.mjs';

test('every refusal of a store that is still in use says that a recent Codex needs a moment', () => {
  for (const key of ['local_cutover_store_busy', 'local_cutover_daemon_busy', 'local_cutover_store_changed']) {
    assert.match(message('en', key), /with local Cairn sessions closed\.|Close local Cairn sessions, then retry\./u);
    assert.match(message('en', key), /If you just used Codex, its background program stays open for a short time\. Wait a minute or two, then retry\.$/u);
    assert.match(message('zh', key), /請關閉本機 Cairn 工作階段後再試。剛用過 Codex 的話，它的背景程式還會開一下，請等一兩分鐘再試。$/u);
  }
});
