// Regenerate the real proof fixture using only the pinned public Chronolog package.
import {readFile,mkdir,writeFile} from 'node:fs/promises'
import {gzipSync} from 'node:zlib'
import {ContentAddressedStore,MemoryBytesStore,parseCasRef,putDeviceRegistryProjectionProof,putObservationCertificate,DEVICE_REGISTRY_VERIFIER_CAS_REF} from '@chronolog/peer-session/kernel'
import {createRequire} from 'node:module'
import {resolve,dirname} from 'node:path'
if(!process.argv[2])throw new Error('Usage: node scripts/make-sharing-proof-fixture.mjs /path/to/chronolog/proofs/device-registry/fixtures/admission')
const base=resolve(process.argv[2])+'/'
const target=JSON.parse(await readFile(base+'target.json','utf8')),journal=await readFile(base+'journal.json'),statement=JSON.parse(journal.toString())
const cas=new ContentAddressedStore({store:new MemoryBytesStore()})
await cas.put(await readFile(createRequire(import.meta.url).resolve('@chronolog/peer-session/device-registry-verifier.wasm')),[],'public')
const refs=await putDeviceRegistryProjectionProof(cas,{receipt:await readFile(base+'receipt.bin'),journal})
const certificate={format:'chronolog-observation/v1',source:statement.source,projection:{kind:'device-authorized',target:statement.target,publicKey:statement.publicKey,wrapKey:statement.wrapKey},coverage:statement.coverage,result:{present:true,value:true},proof:{profile:'risc0-device-registry/v1',...refs,verifierRef:DEVICE_REGISTRY_VERIFIER_CAS_REF}}
const ref=await putObservationCertificate(cas,certificate)
const nodes=await cas.collectSubgraph([parseCasRef(ref)],{allowedPartition:'public'})
const payload={genesis:target.genesis,ops:target.ops,casNodes:target.casNodes,certificate,proofCas:nodes.map(n=>({...n,bytes:[...n.bytes]}))}
const out=resolve(import.meta.dirname,'../server/test/fixtures/device-proof.json')
await mkdir(dirname(out),{recursive:true})
await writeFile(out,JSON.stringify({format:'chronolog-proof-test-fixture/v1',encoding:'gzip-base64',data:gzipSync(JSON.stringify(payload)).toString('base64')})+'\n')
console.log(out)
