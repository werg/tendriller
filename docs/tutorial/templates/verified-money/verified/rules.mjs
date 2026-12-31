// @ts-nocheck Made of the app (ui page Money). Its log runs it.


class Later { constructor(f) { this.f = f; this.v = undefined; } }
const now = x => {
  if (!(x instanceof Later)) return x;
  if (x.f !== null) { const f = x.f; x.f = again; try { x.v = now(f()); } catch (e) { x.f = f; throw e; } x.f = null; }
  return x.v;
};
const again = () => { throw new Error('This needs itself'); };
const later = f => new Later(f);
const none = () => { throw new Error('There is no such case'); };
const field = (x, i) => now(open(now(x)).f[i]);
const call = (f, ...xs) => xs.reduce((g, x) => now(now(g)(x)), now(f));
const list = xs => xs.reduceRight((rest, x) => ({ c: 1, f: [x, rest] }), { c: 0, f: [] });
const items = l => { const out = []; for (l = now(l); l.c === 1; l = now(l.f[1])) out.push(l.f[0]); return out; };
const formOf = type => { if (!Object.hasOwn(forms, type)) throw new Error(type + " wasn't asked for"); return forms[type]; };
const read = (type, x) => { const { c, f } = open(now(x)); return [formOf(type)[c][0], ...f]; };
const make = (type, is, ...f) => {
  const form = formOf(type), c = form.findIndex(([name]) => name === is);
  if (form[c]?.[1] !== f.length) throw new Error('This is no ' + type + ': ' + is);
  return { c, f };
};
// A character and a byte are a number in a few wrappings, with proofs beside it
const number = x => field(field(field(x, 0), 0), 0), wrapped = n => ({ c: 0, f: [{ c: 0, f: [{ c: 0, f: [n, null] }] }] }), byte = x => wrapped(BigInt(x));
const textOf = l => items(l).map(c => String.fromCodePoint(Number(number(field(c, 0))))).join('');
const listOf = s => list([...s].map(c => ({ c: 0, f: [wrapped(BigInt(c.codePointAt(0))), null] })));
const bytesOf = b => { b = now(b); return b instanceof Uint8Array ? b : Uint8Array.from(items(field(b.f[0], 0)), x => Number(number(x))); };
const joined = (a, b) => { const out = new Uint8Array(a.length + b.length); out.set(a); out.set(b, a.length); return out; };
// By hand, since a reducer has no TextEncoder
const bytesOfText = s => {
  const out = [];
  for (const ch of s) {
    const n = ch.codePointAt(0);
    if (n < 128) out.push(n); else if (n < 2048) out.push(192 | n >> 6, 128 | n & 63);
    else if (n < 65536) out.push(224 | n >> 12, 128 | n >> 6 & 63, 128 | n & 63); else out.push(240 | n >> 18, 128 | n >> 12 & 63, 128 | n >> 6 & 63, 128 | n & 63);
  }
  return Uint8Array.from(out);
};
// Lean has a proof beside them that they are a text
const textOfBytes = b => {
  b = bytesOf(b);
  let s = '';
  for (let i = 0; i < b.length;) {
    const x = b[i++], more = x < 128 ? 0 : x < 224 ? 1 : x < 240 ? 2 : 3;
    let n = more === 0 ? x : x & 63 >> more;
    for (let k = 0; k < more; k++) n = n << 6 | b[i++] & 63;
    s += String.fromCodePoint(n);
  }
  return s;
};
// The order of the bytes of two texts is that of their characters' numbers
const compare = (a, b) => {
  if (a === b) return 0;
  const x = [...a], y = [...b];
  for (let i = 0; i < x.length && i < y.length; i++) if (x[i] !== y[i]) return x[i].codePointAt(0) - y[i].codePointAt(0);
  return x.length - y.length;
};
// A number, a text or bytes, looked at as what Lean says it is
const open = x => typeof x === 'bigint' ? (x === 0n ? { c: 0, f: [] } : { c: 1, f: [x - 1n] })
  : typeof x === 'string' ? { c: 0, f: [bytesOfText(x), null] } : x instanceof Uint8Array ? { c: 0, f: [{ c: 0, f: [list(Array.from(x, byte))] }] } : x;
const wrong = () => { throw Object.assign(new Error('NOT_OF_ITS_FORM'), { code: 'NOT_OF_ITS_FORM' }); };
const digits = n => n <= 9007199254740991n && n >= -9007199254740991n ? Number(n) : String(n);
const number_ = x => {
  if (Number.isSafeInteger(x) && !Object.is(x, -0)) return BigInt(x);
  if (typeof x !== 'string' || x.length > 1000 || !/^-?[1-9][0-9]*$/.test(x)) return wrong();
  const n = BigInt(x);
  return typeof digits(n) === 'string' ? n : wrong();
};
const outOf = (form, x) => {
  if (form === 'nat') return digits(now(x));
  if (form === 'int') { const { c, f } = now(x); return digits(c === 0 ? now(f[0]) : -1n - now(f[0])); }
  if (form === 'text') return now(x);
  if (form === 'bool') return now(x).c === 1;
  if (form === 'bytes') return Array.from(bytesOf(x), b => b.toString(16).padStart(2, '0')).join('');
  if (form.list) return items(x).map(y => outOf(form.list, y));
  if (form.maybe) { const { c, f } = now(x); return c === 0 ? null : outOf(form.maybe, f[0]); }
  if (form.pair) return now(x).f.map((y, i) => outOf(form.pair[i], y));
  const { fields, cases, plain } = kinds[form.kind], { c, f } = now(x);
  if (fields) return Object.fromEntries(fields.map(([name, of], i) => [name, outOf(of, f[i])]));
  return plain ? cases[c][0] : [cases[c][0], ...cases[c][1].map((of, i) => outOf(of, f[i]))];
};
const intoOf = (form, x) => {
  if (form === 'nat') { const n = number_(x); return n < 0n ? wrong() : n; }
  if (form === 'int') { const n = number_(x); return n < 0n ? { c: 1, f: [-1n - n] } : { c: 0, f: [n] }; }
  if (form === 'text') return typeof x === 'string' && !/[\uD800-\uDFFF]/u.test(x) ? x : wrong();
  if (form === 'bool') return typeof x === 'boolean' ? { c: x ? 1 : 0, f: [] } : wrong();
  if (form === 'bytes') return typeof x === 'string' && /^([0-9a-f][0-9a-f])*$/.test(x) ? Uint8Array.from(x.match(/../g) ?? [], b => parseInt(b, 16)) : wrong();
  if (form.maybe) return x === null ? { c: 0, f: [] } : { c: 1, f: [intoOf(form.maybe, x)] };
  if (form.list) return Array.isArray(x) ? list(x.map(y => intoOf(form.list, y))) : wrong();
  if (form.pair) return Array.isArray(x) && x.length === 2 ? { c: 0, f: x.map((y, i) => intoOf(form.pair[i], y)) } : wrong();
  const { fields, cases, plain } = kinds[form.kind];
  if (fields) {
    if (typeof x !== 'object' || x === null || Array.isArray(x) || Object.keys(x).length !== fields.length) return wrong();
    return { c: 0, f: fields.map(([name, of]) => (Object.hasOwn(x, name) ? intoOf(of, x[name]) : wrong())) };
  }
  const is = plain ? x : Array.isArray(x) ? x[0] : wrong(), c = cases.findIndex(([name]) => name === is), rest = plain ? [] : x.slice(1);
  return c < 0 || rest.length !== cases[c][1].length ? wrong() : { c, f: rest.map((y, i) => intoOf(cases[c][1][i], y)) };
};
const named = name => (Object.hasOwn(plainForms, name) ? plainForms[name] : wrong());
const out = (form, x) => outOf(named(form), x);
const into = (form, x) => intoOf(named(form), x);
const forms = {"Ui.Rules":[["mk",3]],"Ui.World":[["mk",3]],"Ui.Tx":[["mk",4]],"Except":[["error",1],["ok",1]]}, kinds = {"People.State":{"fields":[["people",{"list":{"kind":"People.Person"}}],["mine","text"]]},"People.Person":{"fields":[["who","text"],["key","text"],["name","text"]]},"People.Command":{"fields":[["key","text"],["name","text"]]}}, plainForms = {"state":{"kind":"People.State"},"command":{"kind":"People.Command"}};
const bool = b => now(b ? k1 : k2), decided = b => ({ c: 0, f: [bool(b), null] });
const r79=later(()=>x80=>x81=>x82=>now(x81));
const r83=later(()=>x84=>x85=>x86=>now(x86));
const r247=later(()=>x248=>x249=>x250=>x251=>now(x250));
const r252=later(()=>x253=>x254=>x255=>x256=>x257=>x258=>now(now(now(x256)(x257))(x258))(later(()=>now(now(now(now(now(k133)(x253))(x254))(x255))(x256))(x258))));
const k0=later(()=>({c:0,f:[later(()=>({c:0,f:[k3,k4,k5]})),later(()=>({c:0,f:[later(()=>({c:0,f:[]})),""]})),x0=>x1=>x2=>now(now(now(now(now(k6)(later(()=>now(now(k7)(k8))(k3))))(later(()=>now(now(now(k9)(k10))(later(()=>now(now(now(k11)(later(()=>now(k12)(x0))))(later(()=>now(k13)(x1))))(x2))))(k1))))(later(()=>now(now(k14)(later(()=>now(now(now(k11)(later(()=>now(k12)(x0))))(later(()=>now(k13)(x1))))(x2))))(k1))))(later(()=>({c:1,f:[later(()=>({c:0,f:[later(()=>now(now(now(now(now(now(k15)(later(()=>now(k16)(k17))))(later(()=>now(k16)(k17))))(later(()=>now(k16)(k17))))(later(()=>now(now(k18)(later(()=>now(k16)(k17))))(later(()=>now(k19)(k17))))))(later(()=>now(now(now(k20)(k17))(x3=>now(now(k21)(later(()=>now(now(now(k22)(k8))(later(()=>now(k23)(x3))))(later(()=>now(k13)(x1))))))(later(()=>now(now(k24)(later(()=>now(now(now(k9)(k8))(later(()=>now(k23)(x3))))(later(()=>now(k13)(x1))))))(later(()=>now(now(k25)(later(()=>now(k23)(x3))))(later(()=>now(k13)(x1)))))))))(later(()=>now(k12)(x0))))))(later(()=>({c:1,f:[later(()=>({c:0,f:[later(()=>now(k13)(x1)),later(()=>now(k26)(x2)),later(()=>now(k27)(x2))]})),later(()=>({c:0,f:[]}))]})))),later(()=>now(k28)(x0))]}))]}))))(later(()=>({c:0,f:["This can’t stand here"]})))]})); // People.rules
const k1=later(()=>({c:1,f:[]})); // Bool.true
const k2=later(()=>({c:0,f:[]})); // Bool.false
const k3=later(()=>null); // People.State
const k4=later(()=>null); // People.Command
const k5=later(()=>x4=>x5=>x6=>now(now(now(now(now(k6)(later(()=>now(k29)(k30))))(later(()=>now(now(k31)(later(()=>now(now(now(k9)(k8))(later(()=>now(k26)(x6))))(later(()=>now(k28)(x4))))))(later(()=>now(now(k31)(later(()=>now(now(now(k9)(k10))(later(()=>now(now(now(k11)(later(()=>now(k12)(x4))))(x5))(x6))))(k1))))(later(()=>now(now(now(k9)(k10))(later(()=>now(now(now(k32)(x4))(x5))(x6))))(k2))))))))(later(()=>now(now(now(now(k33)(later(()=>now(now(now(k9)(k8))(later(()=>now(k26)(x6))))(later(()=>now(k28)(x4))))))(later(()=>now(now(k31)(later(()=>now(now(now(k9)(k10))(later(()=>now(now(now(k11)(later(()=>now(k12)(x4))))(x5))(x6))))(k1))))(later(()=>now(now(now(k9)(k10))(later(()=>now(now(now(k32)(x4))(x5))(x6))))(k2))))))(later(()=>now(now(k25)(later(()=>now(k26)(x6))))(later(()=>now(k28)(x4))))))(later(()=>now(now(now(now(k33)(later(()=>now(now(now(k9)(k10))(later(()=>now(now(now(k11)(later(()=>now(k12)(x4))))(x5))(x6))))(k1))))(later(()=>now(now(now(k9)(k10))(later(()=>now(now(now(k32)(x4))(x5))(x6))))(k2))))(later(()=>now(now(k14)(later(()=>now(now(now(k11)(later(()=>now(k12)(x4))))(x5))(x6))))(k1))))(later(()=>now(now(k14)(later(()=>now(now(now(k32)(x4))(x5))(x6))))(k2))))))))(later(()=>({c:1,f:[later(()=>({c:0,f:[k34,"Let people here pay you",later(()=>({c:1,f:[later(()=>({c:0,f:["They see you as",later(()=>now(k27)(x6))]})),later(()=>({c:1,f:[later(()=>({c:0,f:["Your passkey’s number",later(()=>now(k26)(x6))]})),later(()=>({c:0,f:[]}))]}))]})),later(()=>({c:1,f:["Let them"]})),"en"]}))]}))))(later(()=>({c:0,f:[]})))); // People.means
const k6=later(()=>x7=>x8=>x9=>x10=>x11=>now(now(now(now(now(k35)(x7))(x8))(x9))(x12=>now(x10)))(x13=>now(x11))); // ite
const k7=later(()=>null); // Except
const k8=later(()=>null); // String
const k9=later(()=>null); // Eq
const k10=later(()=>null); // Bool
const k11=later(()=>x14=>x15=>x16=>now(now(k36)(later(()=>now(now(k36)(later(()=>now(k37)(later(()=>now(k26)(x16))))))(later(()=>now(k38)(later(()=>now(k27)(x16))))))))(later(()=>now(now(now(k39)(x14))(x15))(later(()=>now(k26)(x16)))))); // People.Command.ok
const k12=later(()=>x17=>field(x17,0)); // People.State.people
const k13=later(()=>x18=>field(x18,1)); // Ui.Tx.who
const k14=later(()=>now(k40)); // instDecidableEqBool
const k15=later(()=>x19=>x20=>x21=>x22=>field(x22,0)); // HAppend.hAppend
const k16=later(()=>null); // List
const k17=later(()=>null); // People.Person
const k18=later(()=>x23=>x24=>({c:0,f:[x25=>x26=>now(now(now(now(k41)(x23))(x24))(x25))(x26)]})); // instHAppendOfAppend
const k19=later(()=>x27=>({c:0,f:[later(()=>now(k42)(x27))]})); // List.instAppend
const k20=later(()=>_=>p=>l=>now(list(items(l).filter(x=>now(now(p)(x)).c===1)))); // List.filter
const k21=later(()=>x28=>x29=>field(x29,0)); // Decidable.decide
const k22=later(()=>x30=>x31=>x32=>now(k43)(later(()=>now(now(now(k9)(x30))(x31))(x32)))); // Ne
const k23=later(()=>x33=>field(x33,0)); // People.Person.who
const k24=later(()=>x34=>x35=>({c:0,f:[later(()=>now(k44)(later(()=>now(now(k21)(x34))(x35)))),later(()=>now(now(k45)(x34))(x35))]})); // instDecidableNot
const k25=later(()=>now(k46)); // instDecidableEqString
const k26=later(()=>x36=>field(x36,0)); // People.Command.key
const k27=later(()=>x37=>field(x37,1)); // People.Command.name
const k28=later(()=>x38=>field(x38,1)); // People.State.mine
const k29=later(()=>null); // Option
const k30=later(()=>null); // Ui.Sentence
const k31=later(()=>null); // And
const k32=later(()=>x39=>x40=>x41=>now(now(now(k47)(k17))(later(()=>now(k12)(x39))))(x42=>now(now(k36)(later(()=>now(now(k36)(later(()=>now(now(k21)(later(()=>now(now(now(k9)(k8))(later(()=>now(k23)(x42))))(x40))))(later(()=>now(now(k25)(later(()=>now(k23)(x42))))(x40))))))(later(()=>now(now(k21)(later(()=>now(now(now(k9)(k8))(later(()=>now(k48)(x42))))(later(()=>now(k26)(x41))))))(later(()=>now(now(k25)(later(()=>now(k48)(x42))))(later(()=>now(k26)(x41))))))))))(later(()=>now(now(k21)(later(()=>now(now(now(k9)(k8))(later(()=>now(k49)(x42))))(later(()=>now(k27)(x41))))))(later(()=>now(now(k25)(later(()=>now(k49)(x42))))(later(()=>now(k27)(x41))))))))); // People.State.known
const k33=later(()=>x43=>x44=>x45=>x46=>({c:0,f:[later(()=>now(now(k36)(later(()=>now(now(k21)(x43))(x45))))(later(()=>now(now(k21)(x44))(x46)))),later(()=>now(now(now(now(k50)(x43))(x44))(x45))(x46))]})); // instDecidableAnd
const k34=later(()=>({c:3,f:[]})); // Ui.PlaceKind.sheet
const k35=later(()=>x47=>x48=>x49=>x50=>x51=>now(now(now(now(now(k51)(x52=>null))(later(()=>now(now(k21)(x48))(x49))))(x51))(x50))(later(()=>now(now(k52)(x48))(x49)))); // dite
const k36=later(()=>x53=>x54=>now(now(now(now(k53)(x55=>now(k10)))(k2))(x54))(x53)); // Bool.and
const k37=later(()=>x56=>now(now(k36)(later(()=>now(now(k21)(later(()=>now(now(now(k9)(k54))(later(()=>now(now(k55)(k56))(later(()=>now(now(k57)(k56))(later(()=>now(k58)(later(()=>now(k59)(x56))))))))))(later(()=>now(now(now(k60)(k54))(64n))(later(()=>now(k61)(64n))))))))(later(()=>now(now(k62)(later(()=>now(now(k55)(k56))(later(()=>now(now(k57)(k56))(later(()=>now(k58)(later(()=>now(k59)(x56))))))))))(later(()=>now(now(now(k60)(k54))(64n))(later(()=>now(k61)(64n))))))))))(later(()=>now(now(now(k63)(k56))(later(()=>now(now(k57)(k56))(later(()=>now(k58)(later(()=>now(k59)(x56))))))))(k64)))); // People.isKey
const k38=later(()=>x57=>now(now(k36)(later(()=>now(now(k36)(later(()=>now(now(k21)(later(()=>now(now(now(k22)(k8))(x57))(""))))(later(()=>now(now(k24)(later(()=>now(now(now(k9)(k8))(x57))(""))))(later(()=>now(now(k25)(x57))(""))))))))(later(()=>now(now(k21)(later(()=>now(now(now(now(k65)(k54))(k66))(later(()=>now(now(k55)(k56))(later(()=>now(now(k57)(k56))(later(()=>now(k58)(later(()=>now(k59)(x57))))))))))(later(()=>now(now(now(k60)(k54))(60n))(later(()=>now(k61)(60n))))))))(later(()=>now(now(k67)(later(()=>now(now(k55)(k56))(later(()=>now(now(k57)(k56))(later(()=>now(k58)(later(()=>now(k59)(x57))))))))))(later(()=>now(now(now(k60)(k54))(60n))(later(()=>now(k61)(60n))))))))))))(later(()=>now(k68)(x57)))); // People.isName
const k39=later(()=>x58=>x59=>x60=>now(now(now(k63)(k17))(x58))(x61=>now(now(k69)(later(()=>now(now(k21)(later(()=>now(now(now(k9)(k8))(later(()=>now(k23)(x61))))(x59))))(later(()=>now(now(k25)(later(()=>now(k23)(x61))))(x59))))))(later(()=>now(now(k21)(later(()=>now(now(now(k22)(k8))(later(()=>now(k48)(x61))))(x60))))(later(()=>now(now(k24)(later(()=>now(now(now(k9)(k8))(later(()=>now(k48)(x61))))(x60))))(later(()=>now(now(k25)(later(()=>now(k48)(x61))))(x60))))))))); // People.isFree
const k40=later(()=>x62=>x63=>({c:0,f:[later(()=>now(now(k70)(x62))(x63)),later(()=>now(now(k71)(x62))(x63))]})); // Bool.decEq
const k41=later(()=>x64=>x65=>field(x65,0)); // Append.append
const k42=later(()=>_=>a=>b=>now(items(a).reduceRight((r,x)=>({c:1,f:[x,r]}),b))); // List.append
const k43=later(()=>x66=>null); // Not
const k44=later(()=>x67=>now(now(now(now(k53)(x68=>now(k10)))(k1))(k2))(x67)); // Bool.not
const k45=later(()=>null); // instDecidableNot._proof_1
const k46=later(()=>a=>b=>decided(now(a)===now(b))); // String.decEq
const k47=later(()=>_=>l=>p=>{for(l=now(l);l.c===1;l=now(l.f[1]))if(now(now(p)(l.f[0])).c===1)return bool(true);return bool(false);}); // List.any
const k48=later(()=>x69=>field(x69,1)); // People.Person.key
const k49=later(()=>x70=>field(x70,2)); // People.Person.name
const k50=later(()=>null); // instDecidableAnd._proof_1
const k51=later(()=>x71=>x72=>x73=>x74=>now(now(now(now(k53)(x71))(x73))(x74))(x72)); // Bool.casesOn
const k52=later(()=>null); // Decidable.reflects_decide
const k53=later(()=>x75=>x76=>x77=>x78=>{const m=open(now(x78));switch(m.c){case 0:return now([x75,x76,x77].reduce((f,x)=>now(f)(x),r79));case 1:return now([x75,x76,x77].reduce((f,x)=>now(f)(x),r83));}return none();}); // Bool.rec
const k54=later(()=>null); // Nat
const k55=later(()=>_=>l=>BigInt(items(l).length)); // List.length
const k56=later(()=>null); // UInt8
const k57=later(()=>x87=>x88=>field(x88,0)); // Array.toList
const k58=later(()=>x89=>field(x89,0)); // ByteArray.data
const k59=later(()=>x90=>field(x90,0)); // String.toByteArray
const k60=later(()=>x91=>x92=>x93=>field(x93,0)); // OfNat.ofNat
const k61=later(()=>x94=>({c:0,f:[x94]})); // instOfNatNat
const k62=later(()=>now(k72)); // instDecidableEqNat
const k63=later(()=>_=>l=>p=>{for(l=now(l);l.c===1;l=now(l.f[1]))if(now(now(p)(l.f[0])).c===0)return bool(false);return bool(true);}); // List.all
const k64=later(()=>x95=>now(now(k69)(later(()=>now(now(k36)(later(()=>now(now(k21)(later(()=>now(now(now(now(k65)(k54))(k66))(later(()=>now(now(now(k60)(k54))(48n))(later(()=>now(k61)(48n))))))(later(()=>now(k73)(x95))))))(later(()=>now(now(k67)(later(()=>now(now(now(k60)(k54))(48n))(later(()=>now(k61)(48n))))))(later(()=>now(k73)(x95))))))))(later(()=>now(now(k21)(later(()=>now(now(now(now(k65)(k54))(k66))(later(()=>now(k73)(x95))))(later(()=>now(now(now(k60)(k54))(57n))(later(()=>now(k61)(57n))))))))(later(()=>now(now(k67)(later(()=>now(k73)(x95))))(later(()=>now(now(now(k60)(k54))(57n))(later(()=>now(k61)(57n))))))))))))(later(()=>now(now(k36)(later(()=>now(now(k21)(later(()=>now(now(now(now(k65)(k54))(k66))(later(()=>now(now(now(k60)(k54))(97n))(later(()=>now(k61)(97n))))))(later(()=>now(k73)(x95))))))(later(()=>now(now(k67)(later(()=>now(now(now(k60)(k54))(97n))(later(()=>now(k61)(97n))))))(later(()=>now(k73)(x95))))))))(later(()=>now(now(k21)(later(()=>now(now(now(now(k65)(k54))(k66))(later(()=>now(k73)(x95))))(later(()=>now(now(now(k60)(k54))(102n))(later(()=>now(k61)(102n))))))))(later(()=>now(now(k67)(later(()=>now(k73)(x95))))(later(()=>now(now(now(k60)(k54))(102n))(later(()=>now(k61)(102n)))))))))))); // People.hexDigit
const k65=later(()=>x96=>x97=>field(x97,0)); // LE.le
const k66=later(()=>({c:0,f:[k74]})); // instLENat
const k67=later(()=>a=>b=>((a,b)=>decided(a<=b))(now(a),now(b))); // Nat.decLe
const k68=later(()=>x98=>now(now(k75)(k2))(x98)); // Ui.safeText
const k69=later(()=>x99=>x100=>now(now(now(now(k53)(x101=>now(k10)))(x100))(k1))(x99)); // Bool.or
const k70=later(()=>x102=>x103=>now(now(now(now(k76)(x104=>now(k10)))(x103))(x105=>now(k44)(x102)))(x106=>now(x102))); // Bool.beq
const k71=later(()=>null); // Bool.decEq._proof_1
const k72=later(()=>a=>b=>((a,b)=>decided(a===b))(now(a),now(b))); // Nat.decEq
const k73=later(()=>x107=>now(now(k77)(later(()=>now(now(now(k60)(k54))(8n))(later(()=>now(k61)(8n))))))(later(()=>now(k78)(x107)))); // UInt8.toNat
const k74=later(()=>null); // Nat.le
const k75=later(()=>x108=>x109=>now(now(now(k63)(later(()=>now(now(k79)(k80))(k80))))(later(()=>now(now(now(now(k81)(k80))(k80))(later(()=>now(k82)(x109))))(later(()=>({c:1,f:[later(()=>now(k83)(32n)),later(()=>now(k82)(x109))]}))))))(later(()=>now(k84)(x108)))); // Ui.safe
const k76=later(()=>x110=>x111=>x112=>x113=>now(now(now(now(k51)(x114=>now(x110)(x114)))(x111))(later(()=>now(x112)(k85))))(later(()=>now(x113)(k85)))); // Bool.Internal.and.match_1
const k77=later(()=>x115=>x116=>now(now(k86)(later(()=>now(now(now(now(now(now(k87)(k54))(k54))(k54))(later(()=>now(now(now(k88)(k54))(k54))(later(()=>now(now(k89)(k54))(k90))))))(later(()=>now(now(now(k60)(k54))(2n))(later(()=>now(k61)(2n))))))(x115))))(later(()=>now(now(k91)(x115))(x116)))); // BitVec.toNat
const k78=later(()=>x117=>field(x117,0)); // UInt8.toBitVec
const k79=later(()=>null); // Prod
const k80=later(()=>null); // Char
const k81=later(()=>x118=>x119=>now(now(now(now(k92)(x118))(x119))(later(()=>now(now(k79)(x118))(x119))))(later(()=>now(now(k93)(x118))(x119)))); // List.zip
const k82=later(()=>s=>now(listOf(now(s)))); // String.toList
const k83=later(()=>x120=>now(now(now(now(now(k35)(k80))(later(()=>now(k94)(x120))))(later(()=>now(now(now(now(k95)(later(()=>now(now(now(now(k96)(k54))(k97))(x120))(later(()=>now(now(now(k60)(k54))(55296n))(later(()=>now(k61)(55296n))))))))(later(()=>now(now(k31)(later(()=>now(now(now(now(k96)(k54))(k97))(later(()=>now(now(now(k60)(k54))(57343n))(later(()=>now(k61)(57343n))))))(x120))))(later(()=>now(now(now(now(k96)(k54))(k97))(x120))(later(()=>now(now(now(k60)(k54))(1114112n))(later(()=>now(k61)(1114112n))))))))))(later(()=>now(now(k98)(x120))(later(()=>now(now(now(k60)(k54))(55296n))(later(()=>now(k61)(55296n))))))))(later(()=>now(now(now(now(k33)(later(()=>now(now(now(now(k96)(k54))(k97))(later(()=>now(now(now(k60)(k54))(57343n))(later(()=>now(k61)(57343n))))))(x120))))(later(()=>now(now(now(now(k96)(k54))(k97))(x120))(later(()=>now(now(now(k60)(k54))(1114112n))(later(()=>now(k61)(1114112n))))))))(later(()=>now(now(k98)(later(()=>now(now(now(k60)(k54))(57343n))(later(()=>now(k61)(57343n))))))(x120))))(later(()=>now(now(k98)(x120))(later(()=>now(now(now(k60)(k54))(1114112n))(later(()=>now(k61)(1114112n))))))))))))(x121=>now(now(k99)(x120))(x121)))(x122=>({c:0,f:[later(()=>({c:0,f:[later(()=>now(now(now(k100)(later(()=>now(now(now(k60)(k54))(32n))(later(()=>now(k61)(32n))))))(later(()=>now(now(now(k60)(k54))(0n))(later(()=>now(k61)(0n))))))(k101))]})),k102]}))); // Char.ofNat
const k84=later(()=>x123=>x124=>now(now(k69)(later(()=>now(now(k69)(later(()=>now(k103)(later(()=>now(now(now(k104)(k80))(k80))(x124))))))(later(()=>now(now(k36)(x123))(later(()=>now(now(now(now(k105)(k80))(later(()=>now(now(k106)(k80))(k107))))(later(()=>now(now(now(k104)(k80))(k80))(x124))))(later(()=>now(k83)(10n))))))))))(later(()=>now(now(k36)(later(()=>now(now(k36)(later(()=>now(k108)(later(()=>now(now(now(k104)(k80))(k80))(x124))))))(later(()=>now(now(k21)(later(()=>now(now(now(now(k65)(k54))(k66))(later(()=>now(now(now(k60)(k54))(1536n))(later(()=>now(k61)(1536n))))))(later(()=>now(k109)(later(()=>now(now(now(k110)(k80))(k80))(x124))))))))(later(()=>now(now(k67)(later(()=>now(now(now(k60)(k54))(1536n))(later(()=>now(k61)(1536n))))))(later(()=>now(k109)(later(()=>now(now(now(k110)(k80))(k80))(x124))))))))))))(later(()=>now(k44)(later(()=>now(k108)(later(()=>now(now(now(k110)(k80))(k80))(x124)))))))))); // Ui.safeAfter
const k85=later(()=>now(k111)); // Unit.unit
const k86=later(()=>x125=>x126=>field(x126,0)); // Fin.val
const k87=later(()=>x127=>x128=>x129=>x130=>field(x130,0)); // HPow.hPow
const k88=later(()=>x131=>x132=>x133=>({c:0,f:[x134=>x135=>now(now(now(now(now(k112)(x131))(x132))(x133))(x134))(x135)]})); // instHPow
const k89=later(()=>x136=>x137=>({c:0,f:[x138=>x139=>now(now(now(now(k113)(x136))(x137))(x138))(x139)]})); // instPowNat
const k90=later(()=>({c:0,f:[k114]})); // instNatPowNat
const k91=later(()=>x140=>x141=>field(x141,0)); // BitVec.toFin
const k92=later(()=>x142=>x143=>x144=>x145=>x146=>x147=>now(now(now(now(now(k115)(x142))(x148=>null))(x146))(later(()=>now(now(now(now(k116)(x142))(x143))(x144))(x145))))(x147)); // List.zipWith
const k93=later(()=>x149=>x150=>x151=>x152=>({c:0,f:[x151,x152]})); // Prod.mk
const k94=later(()=>x153=>now(now(k117)(later(()=>now(now(now(now(k96)(k54))(k97))(x153))(later(()=>now(now(now(k60)(k54))(55296n))(later(()=>now(k61)(55296n))))))))(later(()=>now(now(k31)(later(()=>now(now(now(now(k96)(k54))(k97))(later(()=>now(now(now(k60)(k54))(57343n))(later(()=>now(k61)(57343n))))))(x153))))(later(()=>now(now(now(now(k96)(k54))(k97))(x153))(later(()=>now(now(now(k60)(k54))(1114112n))(later(()=>now(k61)(1114112n)))))))))); // Nat.isValidChar
const k95=later(()=>x154=>x155=>x156=>x157=>({c:0,f:[later(()=>now(now(k69)(later(()=>now(now(k21)(x154))(x156))))(later(()=>now(now(k21)(x155))(x157)))),later(()=>now(now(now(now(k118)(x154))(x155))(x156))(x157))]})); // instDecidableOr
const k96=later(()=>x158=>x159=>field(x159,0)); // LT.lt
const k97=later(()=>({c:0,f:[k119]})); // instLTNat
const k98=later(()=>a=>b=>((a,b)=>decided(a<b))(now(a),now(b))); // Nat.decLt
const k99=later(()=>x160=>x161=>({c:0,f:[later(()=>({c:0,f:[later(()=>now(now(now(k100)(later(()=>now(now(now(k60)(k54))(32n))(later(()=>now(k61)(32n))))))(x160))(later(()=>now(now(k120)(x160))(x161))))]})),x161]})); // Char.ofNatAux
const k100=later(()=>x162=>x163=>x164=>({c:0,f:[later(()=>({c:0,f:[x163,x164]}))]})); // BitVec.ofNatLT
const k101=later(()=>null); // Char.ofNat._proof_1
const k102=later(()=>null); // Char.ofNat._proof_2
const k103=later(()=>x165=>(x166=>now(now(k36)(later(()=>now(now(k36)(later(()=>now(now(k36)(later(()=>now(now(k36)(later(()=>now(now(k36)(later(()=>now(now(k36)(later(()=>now(now(k21)(later(()=>now(now(now(now(k121)(k54))(k66))(x166))(later(()=>now(now(now(k60)(k54))(32n))(later(()=>now(k61)(32n))))))))(later(()=>now(now(k67)(later(()=>now(now(now(k60)(k54))(32n))(later(()=>now(k61)(32n))))))(x166))))))(later(()=>now(now(k21)(later(()=>now(now(now(k22)(k54))(x166))(later(()=>now(now(now(k60)(k54))(127n))(later(()=>now(k61)(127n))))))))(later(()=>now(now(k24)(later(()=>now(now(now(k9)(k54))(x166))(later(()=>now(now(now(k60)(k54))(127n))(later(()=>now(k61)(127n))))))))(later(()=>now(now(k62)(x166))(later(()=>now(now(now(k60)(k54))(127n))(later(()=>now(k61)(127n))))))))))))))(later(()=>now(k44)(later(()=>now(now(k36)(later(()=>now(now(k21)(later(()=>now(now(now(now(k65)(k54))(k66))(later(()=>now(now(now(k60)(k54))(128n))(later(()=>now(k61)(128n))))))(x166))))(later(()=>now(now(k67)(later(()=>now(now(now(k60)(k54))(128n))(later(()=>now(k61)(128n))))))(x166))))))(later(()=>now(now(k21)(later(()=>now(now(now(now(k65)(k54))(k66))(x166))(later(()=>now(now(now(k60)(k54))(159n))(later(()=>now(k61)(159n))))))))(later(()=>now(now(k67)(x166))(later(()=>now(now(now(k60)(k54))(159n))(later(()=>now(k61)(159n))))))))))))))))(later(()=>now(k44)(later(()=>now(now(k36)(later(()=>now(now(k21)(later(()=>now(now(now(now(k65)(k54))(k66))(later(()=>now(now(now(k60)(k54))(8203n))(later(()=>now(k61)(8203n))))))(x166))))(later(()=>now(now(k67)(later(()=>now(now(now(k60)(k54))(8203n))(later(()=>now(k61)(8203n))))))(x166))))))(later(()=>now(now(k21)(later(()=>now(now(now(now(k65)(k54))(k66))(x166))(later(()=>now(now(now(k60)(k54))(8207n))(later(()=>now(k61)(8207n))))))))(later(()=>now(now(k67)(x166))(later(()=>now(now(now(k60)(k54))(8207n))(later(()=>now(k61)(8207n))))))))))))))))(later(()=>now(k44)(later(()=>now(now(k36)(later(()=>now(now(k21)(later(()=>now(now(now(now(k65)(k54))(k66))(later(()=>now(now(now(k60)(k54))(8234n))(later(()=>now(k61)(8234n))))))(x166))))(later(()=>now(now(k67)(later(()=>now(now(now(k60)(k54))(8234n))(later(()=>now(k61)(8234n))))))(x166))))))(later(()=>now(now(k21)(later(()=>now(now(now(now(k65)(k54))(k66))(x166))(later(()=>now(now(now(k60)(k54))(8238n))(later(()=>now(k61)(8238n))))))))(later(()=>now(now(k67)(x166))(later(()=>now(now(now(k60)(k54))(8238n))(later(()=>now(k61)(8238n))))))))))))))))(later(()=>now(k44)(later(()=>now(now(k36)(later(()=>now(now(k21)(later(()=>now(now(now(now(k65)(k54))(k66))(later(()=>now(now(now(k60)(k54))(8294n))(later(()=>now(k61)(8294n))))))(x166))))(later(()=>now(now(k67)(later(()=>now(now(now(k60)(k54))(8294n))(later(()=>now(k61)(8294n))))))(x166))))))(later(()=>now(now(k21)(later(()=>now(now(now(now(k65)(k54))(k66))(x166))(later(()=>now(now(now(k60)(k54))(8297n))(later(()=>now(k61)(8297n))))))))(later(()=>now(now(k67)(x166))(later(()=>now(now(now(k60)(k54))(8297n))(later(()=>now(k61)(8297n))))))))))))))))(later(()=>now(now(k21)(later(()=>now(now(now(k22)(k54))(x166))(later(()=>now(now(now(k60)(k54))(65279n))(later(()=>now(k61)(65279n))))))))(later(()=>now(now(k24)(later(()=>now(now(now(k9)(k54))(x166))(later(()=>now(now(now(k60)(k54))(65279n))(later(()=>now(k61)(65279n))))))))(later(()=>now(now(k62)(x166))(later(()=>now(now(now(k60)(k54))(65279n))(later(()=>now(k61)(65279n))))))))))))(later(()=>now(k109)(x165)))); // Ui.safeChar
const k104=later(()=>x167=>x168=>x169=>field(x169,0)); // Prod.fst
const k105=later(()=>x170=>x171=>field(x171,0)); // BEq.beq
const k106=later(()=>x172=>x173=>({c:0,f:[x174=>x175=>now(now(k21)(later(()=>now(now(now(k9)(x172))(x174))(x175))))(later(()=>now(now(x173)(x174))(x175)))]})); // instBEqOfDecidableEq
const k107=later(()=>x176=>x177=>({c:0,f:[later(()=>now(now(k21)(later(()=>now(now(now(k9)(k122))(later(()=>now(k123)(x176))))(later(()=>now(k123)(x177))))))(later(()=>now(now(k124)(later(()=>now(k123)(x176))))(later(()=>now(k123)(x177)))))),later(()=>now(now(k125)(x176))(x177))]})); // instDecidableEqChar
const k108=later(()=>x178=>now(now(k69)(later(()=>now(now(now(now(k105)(k54))(later(()=>now(now(k106)(k54))(k62))))(later(()=>now(k109)(x178))))(later(()=>now(now(now(k60)(k54))(8204n))(later(()=>now(k61)(8204n))))))))(later(()=>now(now(now(now(k105)(k54))(later(()=>now(now(k106)(k54))(k62))))(later(()=>now(k109)(x178))))(later(()=>now(now(now(k60)(k54))(8205n))(later(()=>now(k61)(8205n)))))))); // Ui.joiner
const k109=later(()=>x179=>now(k126)(later(()=>now(k123)(x179)))); // Char.toNat
const k110=later(()=>x180=>x181=>x182=>field(x182,1)); // Prod.snd
const k111=later(()=>({c:0,f:[]})); // PUnit.unit
const k112=later(()=>x183=>x184=>x185=>field(x185,0)); // Pow.pow
const k113=later(()=>x186=>x187=>field(x187,0)); // NatPow.pow
const k114=later(()=>a=>b=>((a,b)=>a**b)(now(a),now(b))); // Nat.pow
const k115=later(()=>x188=>x189=>x190=>x191=>field(later(()=>now(now(now(now(k127)(x188))(x189))(x190))(x191)),0)); // List.brecOn
const k116=later(()=>x192=>x193=>x194=>x195=>x196=>x197=>x198=>now(now(now(now(now(now(now(now(k128)(x192))(x193))(x199=>x200=>null))(x196))(x198))(x201=>x202=>x203=>x204=>x205=>({c:1,f:[later(()=>now(now(x195)(x201))(x203)),later(()=>field(x205,0)(x204))]})))(x206=>x207=>x208=>({c:0,f:[]})))(x197)); // List.zipWith._f
const k117=later(()=>null); // Or
const k118=later(()=>null); // instDecidableOr._proof_1
const k119=later(()=>x209=>x210=>now(now(k74)(later(()=>now(k129)(x209))))(x210)); // Nat.lt
const k120=later(()=>x211=>now(k130)(x211)); // Char.ofNatAux._private_1
const k121=later(()=>x212=>x213=>x214=>x215=>now(now(now(now(k65)(x212))(x213))(x215))(x214)); // GE.ge
const k122=later(()=>null); // UInt32
const k123=later(()=>x216=>field(x216,0)); // Char.val
const k124=later(()=>now(k131)); // instDecidableEqUInt32
const k125=later(()=>null); // instDecidableEqChar._proof_1
const k126=later(()=>x217=>now(now(k77)(later(()=>now(now(now(k60)(k54))(32n))(later(()=>now(k61)(32n))))))(later(()=>now(k132)(x217)))); // UInt32.toNat
const k127=later(()=>x218=>x219=>x220=>x221=>now(now(now(now(now(k133)(x218))(x222=>now(now(k134)(later(()=>now(x219)(x222))))(later(()=>now(now(now(k135)(x218))(x219))(x222)))))(later(()=>({c:0,f:[later(()=>now(now(x221)(later(()=>({c:0,f:[]}))))(k111)),k111]}))))(x223=>x224=>x225=>({c:0,f:[later(()=>now(now(x221)(later(()=>({c:1,f:[x223,x224]}))))(x225)),x225]})))(x220)); // List.brecOn.go
const k128=later(()=>x226=>x227=>x228=>x229=>x230=>x231=>x232=>now(now(now(now(now(k136)(x226))(x233=>now(now(x228)(x233))(x230)))(x229))(later(()=>now(now(x232)(later(()=>({c:0,f:[]}))))(x230))))(x234=>x235=>now(now(now(now(now(k136)(x227))(x236=>now(now(x228)(later(()=>({c:1,f:[x234,x235]}))))(x236)))(x230))(later(()=>now(now(x232)(later(()=>({c:1,f:[x234,x235]}))))(later(()=>({c:0,f:[]}))))))(x237=>x238=>now(now(now(now(x231)(x234))(x235))(x237))(x238)))); // List.zipWith.match_1
const k129=later(()=>n=>now(n)+1n); // Nat.succ
const k130=later(()=>null); // _private.Init.Prelude.0.isValidChar_UInt32
const k131=later(()=>x239=>x240=>({c:0,f:[later(()=>now(now(k21)(later(()=>now(now(now(k9)(later(()=>now(k137)(later(()=>now(now(now(k60)(k54))(32n))(later(()=>now(k61)(32n))))))))(later(()=>now(k132)(x239))))(later(()=>now(k132)(x240))))))(later(()=>now(now(now(k138)(later(()=>now(now(now(k60)(k54))(32n))(later(()=>now(k61)(32n))))))(later(()=>now(k132)(x239))))(later(()=>now(k132)(x240)))))),later(()=>now(now(k139)(x239))(x240))]})); // UInt32.decEq
const k132=later(()=>x241=>field(x241,0)); // UInt32.toBitVec
const k133=later(()=>x242=>x243=>x244=>x245=>x246=>{const m=open(now(x246));switch(m.c){case 0:return now([x242,x243,x244,x245].reduce((f,x)=>now(f)(x),r247));case 1:return now([x242,x243,x244,x245,m.f[0],m.f[1]].reduce((f,x)=>now(f)(x),r252));}return none();}); // List.rec
const k134=later(()=>null); // PProd
const k135=later(()=>x259=>x260=>x261=>now(now(now(now(now(k133)(x259))(x262=>null))(k140))(x263=>x264=>x265=>now(now(k134)(later(()=>now(x260)(x264))))(x265)))(x261)); // List.below
const k136=later(()=>x266=>x267=>x268=>x269=>x270=>now(now(now(now(now(k133)(x266))(x267))(x269))(x271=>x272=>x273=>now(now(x270)(x271))(x272)))(x268)); // List.casesOn
const k137=later(()=>null); // BitVec
const k138=later(()=>x274=>now(k141)(x274)); // instDecidableEqBitVec
const k139=later(()=>null); // UInt32.decEq._proof_1
const k140=later(()=>null); // PUnit
const k141=later(()=>x275=>x276=>x277=>({c:0,f:[later(()=>now(now(k21)(later(()=>now(now(now(k9)(later(()=>now(k142)(later(()=>now(now(now(now(now(now(k87)(k54))(k54))(k54))(later(()=>now(now(now(k88)(k54))(k54))(later(()=>now(now(k89)(k54))(k90))))))(later(()=>now(now(now(k60)(k54))(2n))(later(()=>now(k61)(2n))))))(x275))))))(later(()=>now(now(k91)(x275))(x276))))(later(()=>now(now(k91)(x275))(x277))))))(later(()=>now(now(now(k143)(later(()=>now(now(now(now(now(now(k87)(k54))(k54))(k54))(later(()=>now(now(now(k88)(k54))(k54))(later(()=>now(now(k89)(k54))(k90))))))(later(()=>now(now(now(k60)(k54))(2n))(later(()=>now(k61)(2n))))))(x275))))(later(()=>now(now(k91)(x275))(x276))))(later(()=>now(now(k91)(x275))(x277)))))),later(()=>now(now(now(k144)(x275))(x276))(x277))]})); // BitVec.decEq
const k142=later(()=>null); // Fin
const k143=later(()=>x278=>x279=>x280=>({c:0,f:[later(()=>now(now(k21)(later(()=>now(now(now(k9)(k54))(later(()=>now(now(k86)(x278))(x279))))(later(()=>now(now(k86)(x278))(x280))))))(later(()=>now(now(k62)(later(()=>now(now(k86)(x278))(x279))))(later(()=>now(now(k86)(x278))(x280)))))),later(()=>now(now(now(k145)(x278))(x279))(x280))]})); // instDecidableEqFin
const k144=later(()=>null); // BitVec.decEq._proof_1
const k145=later(()=>null); // instDecidableEqFin._proof_1
const roots = {"People.rules":k0};

const [, , start, apply] = read('Ui.Rules', roots["People.rules"]);
export default {
  reduce(state, tx) {
    let command;
    try { command = into('command', tx.payload); } catch { return { ok: false, code: 'app:not_a_command' }; }
    const [is, x] = read('Except', call(apply, state === null ? start : into('state', state), make('Ui.Tx', 'mk', tx.author, tx.account ?? tx.author, tx.opId, BigInt(tx.authorTimestampMs)), command));
    return is === 'ok' ? { ok: true, state: out('state', x) } : { ok: false, code: 'app:refused', detail: now(x) };
  },
  query(state) { return state === null ? out('state', start) : state; },
};
