require('./load.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const { DownloadActivity } = require('../src/ui/downloadActivity.ts');
const { searchFeedback, requestError } = require('../src/ui/network.ts');
const track = {id:'x', title:'<img onerror="bad">', artist:'Band',downloadUrl:'https://private.invalid/raw'};

test('transfer status, non-cancellable save and completed jobs', () => {
  const list = new DownloadActivity();
  list.begin(track,new AbortController());
  assert.ok(list.progress('x','50%'));
  assert.equal(list.progress('x','50%'),false);
  assert.match(list.render(),/50%/);
  assert.match(list.render(),/data-cancel-download/);
  assert.doesNotMatch(list.render(),/<img|private.invalid/);
  list.saving('x');
  assert.doesNotMatch(list.render(),/data-cancel-download/);
  assert.equal(list.progress('x','90%'),false);
  list.finish('x');
  assert.equal(list.render(),'');
  assert.equal(list.badge(),'');
});

test('bounded error list, retry, cancel and logout', () => {
  const list = new DownloadActivity();
  for (let i=0;i<10;i++) {
    const t = {...track,id:String(i)};
    list.begin(t,new AbortController());
    list.finish(t.id,'<script>broken</script>');
  }
  assert.equal(list.failed.size,5);
  assert.ok(list.failed.has('9'));
  assert.doesNotMatch(list.render(),/<script>|private.invalid/);
  const ctrl = new AbortController();
  list.begin(list.failed.get('9').track,ctrl);
  assert.ok(!list.failed.has('9'));
  list.cancelAll();
  assert.ok(ctrl.signal.aborted);
  list.finish('9','cancelled');
  assert.equal(list.render(),'');
});

test('search distinguishes loading, partial success, no matches and retry', () => {
  assert.match(requestError(new Error('HTTP 503')),/временно недоступен/);
  assert.match(requestError(new DOMException('full','QuotaExceededError')),/места/);
  assert.match(searchFeedback(true,null,[],false),/Ищем/);
  assert.match(searchFeedback(false,null,[],true),/data-change-query/);
  assert.match(searchFeedback(false,'offline',[],false),/data-search-retry/);
  const partial = searchFeedback(false,null,['<source>'],false);
  assert.match(partial,/неполные/);
  assert.doesNotMatch(partial,/<source>/);
});
