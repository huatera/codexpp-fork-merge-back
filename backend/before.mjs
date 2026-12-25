import {beforeLaunch} from './main.mjs';

export default async function before(ctx){
  try{
    await beforeLaunch(ctx);
  }catch{
    // A faulty or interrupted request must not prevent Codex from launching.
    console.error('fork-merge-back: check the pending offline request in Codex++.');
  }
}
