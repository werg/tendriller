import {createTransactionalBytesStore, type TransactionalStorageBackend, type ServerlessStorageCondition, type ServerlessStorageMutation} from '../serverless.mjs';

const condition: ServerlessStorageCondition = {key:'revision',expected:null};
const mutations: readonly ServerlessStorageMutation[] = [{key:'revision',value:new Uint8Array([1])},{key:'old',value:null}];
const backend: TransactionalStorageBackend = {
  get: async()=>null,
  put: async(_key,_bytes,_options)=>{},
  conditionalBatch: async(_condition,_changes,_options)=>true,
  entries: async()=>[],
  delete: async()=>true,
};
const store=createTransactionalBytesStore(backend);
if(store.conditionalBatch){const committed: Promise<boolean>=store.conditionalBatch(condition,mutations,{durability:'strict'});void committed;}
if(store.keys){const names: Promise<readonly string[]>=store.keys('cas/');void names;}
if(store.entries){const rows: Promise<readonly {readonly key:string;readonly value:Uint8Array}[]>=store.entries();void rows;}
if(store.delete){const removed: Promise<void>=store.delete('old',{durability:'relaxed'});void removed;}
// @ts-expect-error deletion must be explicit null, not an absent value
const invalidMutation: ServerlessStorageMutation={key:'old'};
void invalidMutation;
