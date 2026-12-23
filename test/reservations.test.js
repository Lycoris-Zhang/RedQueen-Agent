import test from 'node:test';
import assert from 'node:assert/strict';
import {GitHubClient} from '../src/github.js';
test('Migration reservations exclude the current branch and ignore deleted files',async()=>{
  const client=new GitHubClient({repo:'lab/site'});
  client.request=async(method,p,{query})=>{
    assert.equal(method,'GET');
    if(p.endsWith('/pulls')){
      assert.equal(query.base,'nas-rewrite');
      return [{number:1,head:{ref:'self',repo:{full_name:'lab/site'}}},{number:2}];
    }
    assert.ok(p.endsWith('/2/files'));
    return [{filename:'supabase/migrations/0123_example.sql',status:'added'},
      {filename:'supabase/migrations/0124_example.sql',status:'removed'}];
  };
  assert.deepEqual(await client.reservedMigrations('nas-rewrite','self'),['0123_example.sql']);
});
