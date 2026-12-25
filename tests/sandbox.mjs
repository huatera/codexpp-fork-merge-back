import {mkdirSync,mkdtempSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {launchDirectory} from '../backend/offline.mjs';

export function sandbox(prefix){
  const base=resolve('work');
  const stateDir=join(base,'fork-merge-back');
  if(launchDirectory({stateDir})!==stateDir){
    throw Error('Run the tests from a separate checkout, not an installed extension.');
  }
  mkdirSync(base,{recursive:true});
  const home=mkdtempSync(join(base,prefix+'-'));
  process.env.CODEX_HOME=home;
  return home;
}
