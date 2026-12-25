// @ts-nocheck Made of the app (ui page Board). Its log runs it.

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
const forms = {"Ui.Rules":[["mk",3]],"Ui.Tx":[["mk",4]],"Except":[["error",1],["ok",1]]}, kinds = {"Board.State":{"fields":[["tasks",{"list":{"kind":"Board.Task"}}]]},"Board.Task":{"fields":[["key","text"],["title","text"],["notes","text"],["lane","text"],["by_","text"]]},"Board.Command":{"cases":[["add",["text","text"]],["move",["text","text"]],["write",["text","text","text"]],["remove",["text"]]],"plain":false}}, plainForms = {"state":{"kind":"Board.State"},"command":{"kind":"Board.Command"}};
const bool = b => now(b ? k1 : k2), decided = b => ({ c: 0, f: [bool(b), null] });
const r109=later(()=>x110=>x111=>x112=>now(x111));
const r113=later(()=>x114=>x115=>x116=>now(x116));
const r145=later(()=>x146=>x147=>x148=>x149=>x150=>x151=>x152=>now(now(x147)(x151))(x152));
const r153=later(()=>x154=>x155=>x156=>x157=>x158=>x159=>x160=>now(now(x156)(x159))(x160));
const r161=later(()=>x162=>x163=>x164=>x165=>x166=>x167=>x168=>x169=>now(now(now(x165)(x167))(x168))(x169));
const r170=later(()=>x171=>x172=>x173=>x174=>x175=>x176=>now(x175)(x176));
const r200=later(()=>x201=>x202=>x203=>x204=>now(x203));
const r205=later(()=>x206=>x207=>x208=>x209=>x210=>now(x209)(x210));
const k0=later(()=>({c:0,f:[later(()=>({c:0,f:[k3,k4]})),later(()=>({c:0,f:[later(()=>({c:0,f:[]}))]})),x0=>x1=>x2=>now(now(now(now(now(now(k5)(x3=>now(now(k6)(k7))(k3)))(x2))(x4=>x5=>now(now(now(now(now(k8)(later(()=>now(now(k6)(k7))(k3))))(later(()=>now(now(now(k9)(k7))(x4))(""))))(later(()=>now(now(k10)(x4))(""))))(later(()=>({c:0,f:["A card needs a title"]}))))(later(()=>now(now(now(now(now(k8)(later(()=>now(now(k6)(k7))(k3))))(later(()=>now(now(now(k9)(k11))(later(()=>now(k12)(later(()=>now(k13)(x5))))))(k1))))(later(()=>now(now(k14)(later(()=>now(k12)(later(()=>now(k13)(x5))))))(k1))))(later(()=>({c:0,f:["There is no such lane"]}))))(later(()=>now(now(now(now(now(k8)(later(()=>now(now(k6)(k7))(k3))))(later(()=>now(now(now(k9)(k11))(later(()=>now(now(k15)(k16))(later(()=>now(now(k17)(x0))(later(()=>now(k18)(x1))))))))(k1))))(later(()=>now(now(k14)(later(()=>now(now(k15)(k16))(later(()=>now(now(k17)(x0))(later(()=>now(k18)(x1))))))))(k1))))(later(()=>({c:0,f:["That card is there"]}))))(later(()=>({c:1,f:[later(()=>({c:0,f:[later(()=>now(now(now(now(now(now(k19)(later(()=>now(k20)(k16))))(later(()=>now(k20)(k16))))(later(()=>now(k20)(k16))))(later(()=>now(now(k21)(later(()=>now(k20)(k16))))(later(()=>now(k22)(k16))))))(later(()=>now(k23)(x0))))(later(()=>({c:1,f:[later(()=>({c:0,f:[later(()=>now(k18)(x1)),x4,"",x5,later(()=>now(k24)(x1))]})),later(()=>({c:0,f:[]}))]}))))]}))]})))))))))(x6=>x7=>now(now(now(now(now(k8)(later(()=>now(now(k6)(k7))(k3))))(later(()=>now(now(now(k9)(k11))(later(()=>now(k13)(x7))))(k1))))(later(()=>now(now(k14)(later(()=>now(k13)(x7))))(k1))))(later(()=>now(now(now(k25)(x0))(x6))(x8=>({c:0,f:[later(()=>now(k26)(x8)),later(()=>now(k27)(x8)),later(()=>now(k28)(x8)),x7,later(()=>now(k29)(x8))]})))))(later(()=>({c:0,f:["There is no such lane"]})))))(x9=>x10=>x11=>now(now(now(now(now(k8)(later(()=>now(now(k6)(k7))(k3))))(later(()=>now(now(now(k9)(k7))(x10))(""))))(later(()=>now(now(k10)(x10))(""))))(later(()=>({c:0,f:["A card needs a title"]}))))(later(()=>now(now(now(k25)(x0))(x9))(x12=>({c:0,f:[later(()=>now(k26)(x12)),x10,x11,later(()=>now(k30)(x12)),later(()=>now(k29)(x12))]}))))))(x13=>now(now(now(now(k31)(x14=>now(now(k6)(k7))(k3)))(later(()=>now(now(k17)(x0))(x13))))(x15=>({c:0,f:["There is no such card"]})))(x16=>now(now(now(now(now(k8)(later(()=>now(now(k6)(k7))(k3))))(later(()=>now(now(now(k9)(k7))(later(()=>now(k29)(x16))))(later(()=>now(k24)(x1))))))(later(()=>now(now(k10)(later(()=>now(k29)(x16))))(later(()=>now(k24)(x1))))))(later(()=>({c:1,f:[later(()=>({c:0,f:[later(()=>now(now(now(k32)(k16))(x17=>now(now(k33)(later(()=>now(now(now(k34)(k7))(later(()=>now(k26)(x17))))(x13))))(later(()=>now(now(k35)(later(()=>now(now(now(k9)(k7))(later(()=>now(k26)(x17))))(x13))))(later(()=>now(now(k10)(later(()=>now(k26)(x17))))(x13)))))))(later(()=>now(k23)(x0))))]}))]}))))(later(()=>({c:0,f:["Only whoever wrote a card can remove it"]})))))]})); // Board.rules
const k1=later(()=>({c:1,f:[]})); // Bool.true
const k2=later(()=>({c:0,f:[]})); // Bool.false
const k3=later(()=>null); // Board.State
const k4=later(()=>null); // Board.Command
const k5=later(()=>x18=>x19=>x20=>x21=>x22=>x23=>now(now(now(now(now(now(k36)(x24=>now(x18)(x24)))(x19))(x25=>x26=>now(now(x20)(x25))(x26)))(x27=>x28=>now(now(x21)(x27))(x28)))(x29=>x30=>x31=>now(now(now(x22)(x29))(x30))(x31)))(x32=>now(x23)(x32))); // Board.rules.match_3
const k6=later(()=>null); // Except
const k7=later(()=>null); // String
const k8=later(()=>x33=>x34=>x35=>x36=>x37=>now(now(now(now(now(k37)(x33))(x34))(x35))(x38=>now(x36)))(x39=>now(x37))); // ite
const k9=later(()=>null); // Eq
const k10=later(()=>now(k38)); // instDecidableEqString
const k11=later(()=>null); // Bool
const k12=later(()=>x40=>now(now(now(now(k39)(x41=>now(k11)))(k1))(k2))(x40)); // Bool.not
const k13=later(()=>x42=>now(now(k15)(k7))(later(()=>now(now(k40)(k41))(x42)))); // Board.isLane
const k14=later(()=>now(k42)); // instDecidableEqBool
const k15=later(()=>x43=>x44=>now(now(now(now(now(k43)(x43))(x45=>now(k11)))(x44))(x46=>now(k1)))(x47=>now(k2))); // Option.isSome
const k16=later(()=>null); // Board.Task
const k17=later(()=>x48=>x49=>now(now(now(k44)(k16))(x50=>now(now(k33)(later(()=>now(now(now(k9)(k7))(later(()=>now(k26)(x50))))(x49))))(later(()=>now(now(k10)(later(()=>now(k26)(x50))))(x49)))))(later(()=>now(k23)(x48)))); // Board.State.find
const k18=later(()=>x51=>field(x51,2)); // Ui.Tx.id
const k19=later(()=>x52=>x53=>x54=>x55=>field(x55,0)); // HAppend.hAppend
const k20=later(()=>null); // List
const k21=later(()=>x56=>x57=>({c:0,f:[x58=>x59=>now(now(now(now(k45)(x56))(x57))(x58))(x59)]})); // instHAppendOfAppend
const k22=later(()=>x60=>({c:0,f:[later(()=>now(k46)(x60))]})); // List.instAppend
const k23=later(()=>x61=>field(x61,0)); // Board.State.tasks
const k24=later(()=>x62=>field(x62,1)); // Ui.Tx.who
const k25=later(()=>x63=>x64=>x65=>now(now(now(now(now(k8)(later(()=>now(now(k6)(k7))(k3))))(later(()=>now(now(now(k9)(k11))(later(()=>now(now(k15)(k16))(later(()=>now(now(k17)(x63))(x64))))))(k1))))(later(()=>now(now(k14)(later(()=>now(now(k15)(k16))(later(()=>now(now(k17)(x63))(x64))))))(k1))))(later(()=>({c:1,f:[later(()=>({c:0,f:[later(()=>now(now(now(now(k47)(k16))(k16))(x66=>now(now(now(now(now(k8)(k16))(later(()=>now(now(now(k9)(k7))(later(()=>now(k26)(x66))))(x64))))(later(()=>now(now(k10)(later(()=>now(k26)(x66))))(x64))))(later(()=>now(x65)(x66))))(x66)))(later(()=>now(k23)(x63))))]}))]}))))(later(()=>({c:0,f:["There is no such card"]})))); // Board.change
const k26=later(()=>x67=>field(x67,0)); // Board.Task.key
const k27=later(()=>x68=>field(x68,1)); // Board.Task.title
const k28=later(()=>x69=>field(x69,2)); // Board.Task.notes
const k29=later(()=>x70=>field(x70,4)); // Board.Task.by_
const k30=later(()=>x71=>field(x71,3)); // Board.Task.lane
const k31=later(()=>x72=>x73=>x74=>x75=>now(now(now(now(now(k48)(k16))(x76=>now(x72)(x76)))(x73))(later(()=>now(x74)(k49))))(x77=>now(x75)(x77))); // Board.rules.match_1
const k32=later(()=>_=>p=>l=>now(list(items(l).filter(x=>now(now(p)(x)).c===1)))); // List.filter
const k33=later(()=>x78=>x79=>field(x79,0)); // Decidable.decide
const k34=later(()=>x80=>x81=>x82=>now(k50)(later(()=>now(now(now(k9)(x80))(x81))(x82)))); // Ne
const k35=later(()=>x83=>x84=>({c:0,f:[later(()=>now(k12)(later(()=>now(now(k33)(x83))(x84)))),later(()=>now(now(k51)(x83))(x84))]})); // instDecidableNot
const k36=later(()=>x85=>x86=>x87=>x88=>x89=>x90=>now(now(now(now(now(now(k52)(x85))(x91=>x92=>now(now(x87)(x91))(x92)))(x93=>x94=>now(now(x88)(x93))(x94)))(x95=>x96=>x97=>now(now(now(x89)(x95))(x96))(x97)))(x98=>now(x90)(x98)))(x86)); // Board.Command.casesOn
const k37=later(()=>x99=>x100=>x101=>x102=>x103=>now(now(now(now(now(k53)(x104=>null))(later(()=>now(now(k33)(x100))(x101))))(x103))(x102))(later(()=>now(now(k54)(x100))(x101)))); // dite
const k38=later(()=>a=>b=>decided(now(a)===now(b))); // String.decEq
const k39=later(()=>x105=>x106=>x107=>x108=>{const m=open(now(x108));switch(m.c){case 0:return now([x105,x106,x107].reduce((f,x)=>now(f)(x),r109));case 1:return now([x105,x106,x107].reduce((f,x)=>now(f)(x),r113));}return none();}); // Bool.rec
const k40=later(()=>x117=>x118=>now(now(now(now(k55)(k56))(k7))(x119=>now(k57)(x119)))(later(()=>now(now(now(k44)(k56))(x120=>now(now(k33)(later(()=>now(now(now(k9)(k7))(later(()=>now(k58)(x120))))(x118))))(later(()=>now(now(k10)(later(()=>now(k58)(x120))))(x118)))))(x117)))); // Ui.Choice.find
const k41=later(()=>({c:1,f:[later(()=>({c:0,f:["todo","To do"]})),later(()=>({c:1,f:[later(()=>({c:0,f:["doing","Doing"]})),later(()=>({c:1,f:[later(()=>({c:0,f:["review","Review"]})),later(()=>({c:1,f:[later(()=>({c:0,f:["done","Done"]})),later(()=>({c:0,f:[]}))]}))]}))]}))]})); // Board.lanes
const k42=later(()=>x121=>x122=>({c:0,f:[later(()=>now(now(k59)(x121))(x122)),later(()=>now(now(k60)(x121))(x122))]})); // Bool.decEq
const k43=later(()=>x123=>x124=>x125=>x126=>x127=>now(now(now(now(now(k48)(x123))(x128=>now(x124)(x128)))(x125))(later(()=>now(x127)(k49))))(x129=>now(x126)(x129))); // Option.isSome.match_1
const k44=later(()=>_=>p=>l=>{for(l=now(l);l.c===1;l=now(l.f[1]))if(now(now(p)(l.f[0])).c===1)return {c:1,f:[l.f[0]]};return {c:0,f:[]};}); // List.find?
const k45=later(()=>x130=>x131=>field(x131,0)); // Append.append
const k46=later(()=>_=>a=>b=>now(items(a).reduceRight((r,x)=>({c:1,f:[x,r]}),b))); // List.append
const k47=later(()=>_=>_=>f=>l=>now(list(items(l).map(x=>later(()=>now(f)(x)))))); // List.map
const k48=later(()=>x132=>x133=>x134=>x135=>x136=>now(now(now(now(now(k61)(x132))(x133))(x135))(x137=>now(x136)(x137)))(x134)); // Option.casesOn
const k49=later(()=>now(k62)); // Unit.unit
const k50=later(()=>x138=>null); // Not
const k51=later(()=>null); // instDecidableNot._proof_1
const k52=later(()=>x139=>x140=>x141=>x142=>x143=>x144=>{const m=open(now(x144));switch(m.c){case 0:return now([x139,x140,x141,x142,x143,m.f[0],m.f[1]].reduce((f,x)=>now(f)(x),r145));case 1:return now([x139,x140,x141,x142,x143,m.f[0],m.f[1]].reduce((f,x)=>now(f)(x),r153));case 2:return now([x139,x140,x141,x142,x143,m.f[0],m.f[1],m.f[2]].reduce((f,x)=>now(f)(x),r161));case 3:return now([x139,x140,x141,x142,x143,m.f[0]].reduce((f,x)=>now(f)(x),r170));}return none();}); // Board.Command.rec
const k53=later(()=>x177=>x178=>x179=>x180=>now(now(now(now(k39)(x177))(x179))(x180))(x178)); // Bool.casesOn
const k54=later(()=>null); // Decidable.reflects_decide
const k55=later(()=>x181=>x182=>x183=>x184=>now(now(now(now(now(k63)(x181))(x185=>now(k64)(x182)))(x184))(x186=>({c:1,f:[later(()=>now(x183)(x186))]})))(x187=>({c:0,f:[]}))); // Option.map
const k56=later(()=>null); // Ui.Choice
const k57=later(()=>x188=>field(x188,1)); // Ui.Choice.label
const k58=later(()=>x189=>field(x189,0)); // Ui.Choice.key
const k59=later(()=>x190=>x191=>now(now(now(now(k65)(x192=>now(k11)))(x191))(x193=>now(k12)(x190)))(x194=>now(x190))); // Bool.beq
const k60=later(()=>null); // Bool.decEq._proof_1
const k61=later(()=>x195=>x196=>x197=>x198=>x199=>{const m=open(now(x199));switch(m.c){case 0:return now([x195,x196,x197,x198].reduce((f,x)=>now(f)(x),r200));case 1:return now([x195,x196,x197,x198,m.f[0]].reduce((f,x)=>now(f)(x),r205));}return none();}); // Option.rec
const k62=later(()=>({c:0,f:[]})); // PUnit.unit
const k63=later(()=>x211=>x212=>x213=>x214=>x215=>now(now(now(now(now(k48)(x211))(x216=>now(x212)(x216)))(x213))(later(()=>now(x215)(k49))))(x217=>now(x214)(x217))); // Option.getD.match_1
const k64=later(()=>null); // Option
const k65=later(()=>x218=>x219=>x220=>x221=>now(now(now(now(k53)(x222=>now(x218)(x222)))(x219))(later(()=>now(x220)(k49))))(later(()=>now(x221)(k49)))); // Bool.Internal.and.match_1
const roots = {"Board.rules":k0};

const [, , start, apply] = read('Ui.Rules', roots["Board.rules"]);
export default {
  reduce(state, tx) {
    let command;
    try { command = into('command', tx.payload); } catch { return { ok: false, code: 'app:not_a_command' }; }
    const [is, x] = read('Except', call(apply, state === null ? start : into('state', state), make('Ui.Tx', 'mk', tx.author, tx.account ?? tx.author, tx.opId, BigInt(tx.authorTimestampMs)), command));
    return is === 'ok' ? { ok: true, state: out('state', x) } : { ok: false, code: 'app:refused', detail: now(x) };
  },
  query(state) { return state === null ? out('state', start) : state; },
};
