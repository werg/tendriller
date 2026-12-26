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
const forms = {"Ui.Rules":[["mk",3]],"Ui.World":[["mk",3]],"Ui.Tx":[["mk",4]],"Except":[["error",1],["ok",1]]}, kinds = {"Board.State":{"fields":[["tasks",{"list":{"kind":"Board.Task"}}]]},"Board.Task":{"fields":[["key","text"],["title","text"],["notes","text"],["lane","text"],["by_","text"]]},"Board.Command":{"cases":[["add",["text","text"]],["move",["text","text","text"]],["write",["text","text","text","text","text"]],["remove",["text","text"]]],"plain":false}}, plainForms = {"state":{"kind":"Board.State"},"command":{"kind":"Board.Command"}};
const bool = b => now(b ? k1 : k2), decided = b => ({ c: 0, f: [bool(b), null] });
const r222=later(()=>x223=>x224=>x225=>now(x224));
const r226=later(()=>x227=>x228=>x229=>now(x229));
const r319=later(()=>x320=>x321=>x322=>x323=>x324=>x325=>x326=>now(now(x321)(x325))(x326));
const r327=later(()=>x328=>x329=>x330=>x331=>x332=>x333=>x334=>x335=>now(now(now(x330)(x333))(x334))(x335));
const r336=later(()=>x337=>x338=>x339=>x340=>x341=>x342=>x343=>x344=>x345=>x346=>now(now(now(now(now(x340)(x342))(x343))(x344))(x345))(x346));
const r347=later(()=>x348=>x349=>x350=>x351=>x352=>x353=>x354=>now(now(x352)(x353))(x354));
const r393=later(()=>x394=>x395=>x396=>x397=>now(x396));
const r398=later(()=>x399=>x400=>x401=>x402=>x403=>now(x402)(x403));
const r660=later(()=>x661=>x662=>x663=>now(x662));
const r664=later(()=>x665=>x666=>x667=>x668=>now(now(x667)(x668))(later(()=>now(now(now(now(k245)(x665))(x666))(x667))(x668))));
const r707=later(()=>x708=>x709=>x710=>x711=>now(x709));
const r712=later(()=>x713=>x714=>x715=>x716=>now(x715));
const r717=later(()=>x718=>x719=>x720=>x721=>now(x721));
const r762=later(()=>x763=>x764=>x765=>x766=>now(x765));
const r767=later(()=>x768=>x769=>x770=>x771=>x772=>x773=>now(now(now(x771)(x772))(x773))(later(()=>now(now(now(now(now(k262)(x768))(x769))(x770))(x771))(x773))));
const r817=later(()=>x818=>x819=>x820=>x821=>x822=>now(now(x820)(x821))(x822));
const k0=later(()=>({c:0,f:[later(()=>({c:0,f:[k3,k4,k5]})),later(()=>({c:0,f:[later(()=>({c:0,f:[]}))]})),x0=>x1=>x2=>now(now(now(now(now(now(k6)(x3=>now(now(k7)(k8))(k3)))(x2))(x4=>x5=>now(now(now(now(now(k9)(later(()=>now(now(k7)(k8))(k3))))(later(()=>now(now(now(k10)(k8))(x4))(""))))(later(()=>now(now(k11)(x4))(""))))(later(()=>({c:0,f:["A card needs a title"]}))))(later(()=>now(now(now(now(now(k9)(later(()=>now(now(k7)(k8))(k3))))(later(()=>now(now(now(k10)(k12))(later(()=>now(k13)(later(()=>now(k14)(x5))))))(k1))))(later(()=>now(now(k15)(later(()=>now(k13)(later(()=>now(k14)(x5))))))(k1))))(later(()=>({c:0,f:["There is no such lane"]}))))(later(()=>now(now(now(now(now(k9)(later(()=>now(now(k7)(k8))(k3))))(later(()=>now(now(now(k10)(k12))(later(()=>now(now(k16)(k17))(later(()=>now(now(k18)(x0))(later(()=>now(k19)(x1))))))))(k1))))(later(()=>now(now(k15)(later(()=>now(now(k16)(k17))(later(()=>now(now(k18)(x0))(later(()=>now(k19)(x1))))))))(k1))))(later(()=>({c:0,f:["That card is there"]}))))(later(()=>({c:1,f:[later(()=>({c:0,f:[later(()=>now(now(now(now(now(now(k20)(later(()=>now(k21)(k17))))(later(()=>now(k21)(k17))))(later(()=>now(k21)(k17))))(later(()=>now(now(k22)(later(()=>now(k21)(k17))))(later(()=>now(k23)(k17))))))(later(()=>now(k24)(x0))))(later(()=>({c:1,f:[later(()=>({c:0,f:[later(()=>now(k19)(x1)),x4,"",x5,later(()=>now(k25)(x1))]})),later(()=>({c:0,f:[]}))]}))))]}))]})))))))))(x6=>x7=>x8=>now(now(now(now(now(k9)(later(()=>now(now(k7)(k8))(k3))))(later(()=>now(now(now(k10)(k12))(later(()=>now(k14)(x8))))(k1))))(later(()=>now(now(k15)(later(()=>now(k14)(x8))))(k1))))(later(()=>now(now(now(now(k26)(x0))(x6))(x9=>now(now(now(now(k27)(k8))(later(()=>now(now(k28)(k8))(later(()=>now(now(k29)(k8))(later(()=>now(now(k30)(k8))(k31))))))))(later(()=>now(k32)(x9))))(x7)))(x10=>({c:0,f:[later(()=>now(k33)(x10)),later(()=>now(k32)(x10)),later(()=>now(k34)(x10)),x8,later(()=>now(k35)(x10))]})))))(later(()=>({c:0,f:["There is no such lane"]})))))(x11=>x12=>x13=>x14=>x15=>now(now(now(now(now(k9)(later(()=>now(now(k7)(k8))(k3))))(later(()=>now(now(now(k10)(k8))(x14))(""))))(later(()=>now(now(k11)(x14))(""))))(later(()=>({c:0,f:["A card needs a title"]}))))(later(()=>now(now(now(now(k26)(x0))(x11))(x16=>now(now(k36)(later(()=>now(now(now(now(k27)(k8))(later(()=>now(now(k28)(k8))(later(()=>now(now(k29)(k8))(later(()=>now(now(k30)(k8))(k31))))))))(later(()=>now(k32)(x16))))(x12))))(later(()=>now(now(now(now(k27)(k8))(later(()=>now(now(k28)(k8))(later(()=>now(now(k29)(k8))(later(()=>now(now(k30)(k8))(k31))))))))(later(()=>now(k34)(x16))))(x13)))))(x17=>({c:0,f:[later(()=>now(k33)(x17)),x14,x15,later(()=>now(k37)(x17)),later(()=>now(k35)(x17))]}))))))(x18=>x19=>now(now(now(now(k38)(x20=>now(now(k7)(k8))(k3)))(later(()=>now(now(k18)(x0))(x18))))(x21=>({c:0,f:["There is no such card"]})))(x22=>now(now(now(now(now(k9)(later(()=>now(now(k7)(k8))(k3))))(later(()=>now(now(now(k39)(k8))(later(()=>now(k32)(x22))))(x19))))(later(()=>now(now(k40)(later(()=>now(now(now(k10)(k8))(later(()=>now(k32)(x22))))(x19))))(later(()=>now(now(k11)(later(()=>now(k32)(x22))))(x19))))))(later(()=>({c:0,f:[k41]}))))(later(()=>now(now(now(now(now(k9)(later(()=>now(now(k7)(k8))(k3))))(later(()=>now(now(now(k10)(k8))(later(()=>now(k35)(x22))))(later(()=>now(k25)(x1))))))(later(()=>now(now(k11)(later(()=>now(k35)(x22))))(later(()=>now(k25)(x1))))))(later(()=>({c:1,f:[later(()=>({c:0,f:[later(()=>now(now(now(k42)(k17))(x23=>now(now(k43)(later(()=>now(now(now(k39)(k8))(later(()=>now(k33)(x23))))(x18))))(later(()=>now(now(k40)(later(()=>now(now(now(k10)(k8))(later(()=>now(k33)(x23))))(x18))))(later(()=>now(now(k11)(later(()=>now(k33)(x23))))(x18)))))))(later(()=>now(k24)(x0))))]}))]}))))(later(()=>({c:0,f:["Only whoever wrote a card can remove it"]})))))))]})); // Board.rules
const k1=later(()=>({c:1,f:[]})); // Bool.true
const k2=later(()=>({c:0,f:[]})); // Bool.false
const k3=later(()=>null); // Board.State
const k4=later(()=>null); // Board.Command
const k5=later(()=>x24=>x25=>x26=>now(now(now(now(now(now(k6)(x27=>now(k44)(k45)))(x26))(x28=>x29=>now(now(now(now(k46)(x30=>now(k44)(k45)))(later(()=>now(k47)(x29))))(x31=>now(now(now(now(now(k9)(later(()=>now(k44)(k45))))(later(()=>now(now(now(k39)(k8))(x28))(""))))(later(()=>now(now(k40)(later(()=>now(now(now(k10)(k8))(x28))(""))))(later(()=>now(now(k11)(x28))(""))))))(later(()=>({c:1,f:[later(()=>({c:0,f:[k48,"New card",later(()=>({c:1,f:[later(()=>({c:0,f:["Title",x28]})),later(()=>({c:0,f:[]}))]})),later(()=>({c:1,f:[later(()=>now(now(now(now(now(now(k20)(k8))(k8))(k8))(later(()=>now(now(k22)(k8))(k49))))("Add to "))(x31))]})),"en"]}))]}))))(later(()=>({c:0,f:[]})))))(x32=>({c:0,f:[]}))))(x33=>x34=>x35=>now(now(now(now(now(k50)(x36=>x37=>now(k44)(k45)))(later(()=>now(now(k18)(x24))(x33))))(later(()=>now(k47)(x35))))(x38=>x39=>now(now(now(now(now(k9)(later(()=>now(k44)(k45))))(later(()=>now(now(now(k39)(k8))(later(()=>now(k32)(x38))))(x34))))(later(()=>now(now(k40)(later(()=>now(now(now(k10)(k8))(later(()=>now(k32)(x38))))(x34))))(later(()=>now(now(k11)(later(()=>now(k32)(x38))))(x34))))))(later(()=>({c:0,f:[]}))))(later(()=>now(now(now(now(now(k9)(later(()=>now(k44)(k45))))(later(()=>now(now(now(k10)(k12))(later(()=>now(now(now(k51)(x24))(x33))(x34))))(k1))))(later(()=>now(now(k15)(later(()=>now(now(now(k51)(x24))(x33))(x34))))(k1))))(later(()=>({c:1,f:[later(()=>({c:0,f:[k52,"Move card",later(()=>({c:1,f:[later(()=>({c:0,f:["Card",x34]})),later(()=>({c:1,f:[later(()=>({c:0,f:["To",x39]})),later(()=>({c:0,f:[]}))]}))]})),later(()=>({c:0,f:[]})),"en"]}))]}))))(later(()=>({c:1,f:[later(()=>({c:0,f:[k53,"Move card",later(()=>({c:1,f:[later(()=>({c:0,f:["To",x39]})),later(()=>now(k54)(x38))]})),later(()=>({c:1,f:["Move"]})),"en"]}))]})))))))(x40=>x41=>({c:0,f:[]}))))(x42=>x43=>x44=>x45=>x46=>now(now(now(now(k55)(x47=>now(k44)(k45)))(later(()=>now(now(k18)(x24))(x42))))(x48=>now(now(now(now(now(k9)(later(()=>now(k44)(k45))))(later(()=>now(now(k56)(later(()=>now(now(now(k39)(k8))(later(()=>now(k32)(x48))))(x43))))(later(()=>now(now(k56)(later(()=>now(now(now(k39)(k8))(later(()=>now(k34)(x48))))(x44))))(later(()=>now(now(now(k10)(k8))(x45))(""))))))))(later(()=>now(now(now(now(k57)(later(()=>now(now(now(k39)(k8))(later(()=>now(k32)(x48))))(x43))))(later(()=>now(now(k56)(later(()=>now(now(now(k39)(k8))(later(()=>now(k34)(x48))))(x44))))(later(()=>now(now(now(k10)(k8))(x45))(""))))))(later(()=>now(now(k40)(later(()=>now(now(now(k10)(k8))(later(()=>now(k32)(x48))))(x43))))(later(()=>now(now(k11)(later(()=>now(k32)(x48))))(x43))))))(later(()=>now(now(now(now(k57)(later(()=>now(now(now(k39)(k8))(later(()=>now(k34)(x48))))(x44))))(later(()=>now(now(now(k10)(k8))(x45))(""))))(later(()=>now(now(k40)(later(()=>now(now(now(k10)(k8))(later(()=>now(k34)(x48))))(x44))))(later(()=>now(now(k11)(later(()=>now(k34)(x48))))(x44))))))(later(()=>now(now(k11)(x45))(""))))))))(later(()=>({c:0,f:[]}))))(later(()=>now(now(now(now(now(k9)(later(()=>now(k44)(k45))))(later(()=>now(now(now(k10)(k12))(later(()=>now(now(now(k51)(x24))(x42))(x43))))(k1))))(later(()=>now(now(k15)(later(()=>now(now(now(k51)(x24))(x42))(x43))))(k1))))(later(()=>({c:1,f:[later(()=>({c:0,f:[k48,later(()=>now(now(now(now(now(now(k20)(k8))(k8))(k8))(later(()=>now(now(k22)(k8))(k49))))("Edit card: "))(x43)),later(()=>({c:1,f:[later(()=>({c:0,f:["Title",x45]})),later(()=>({c:1,f:[later(()=>({c:0,f:["Notes",x46]})),later(()=>({c:0,f:[]}))]}))]})),later(()=>({c:1,f:["Save"]})),"en"]}))]}))))(later(()=>({c:1,f:[later(()=>({c:0,f:[k53,"Edit card",later(()=>({c:1,f:[later(()=>({c:0,f:["New title",x45]})),later(()=>({c:1,f:[later(()=>({c:0,f:["New notes",x46]})),later(()=>now(k54)(x48))]}))]})),later(()=>({c:1,f:["Save"]})),"en"]}))]})))))))(x49=>({c:0,f:[]}))))(x50=>x51=>now(now(now(now(k55)(x52=>now(k44)(k45)))(later(()=>now(now(k18)(x24))(x50))))(x53=>now(now(now(now(now(k9)(later(()=>now(k44)(k45))))(later(()=>now(now(k56)(later(()=>now(now(now(k39)(k8))(later(()=>now(k32)(x53))))(x51))))(later(()=>now(now(now(k39)(k8))(later(()=>now(k35)(x53))))(x25))))))(later(()=>now(now(now(now(k57)(later(()=>now(now(now(k39)(k8))(later(()=>now(k32)(x53))))(x51))))(later(()=>now(now(now(k39)(k8))(later(()=>now(k35)(x53))))(x25))))(later(()=>now(now(k40)(later(()=>now(now(now(k10)(k8))(later(()=>now(k32)(x53))))(x51))))(later(()=>now(now(k11)(later(()=>now(k32)(x53))))(x51))))))(later(()=>now(now(k40)(later(()=>now(now(now(k10)(k8))(later(()=>now(k35)(x53))))(x25))))(later(()=>now(now(k11)(later(()=>now(k35)(x53))))(x25))))))))(later(()=>({c:0,f:[]}))))(later(()=>now(now(now(now(now(k9)(later(()=>now(k44)(k45))))(later(()=>now(now(now(k10)(k12))(later(()=>now(now(now(k51)(x24))(x50))(x51))))(k1))))(later(()=>now(now(k15)(later(()=>now(now(now(k51)(x24))(x50))(x51))))(k1))))(later(()=>({c:1,f:[later(()=>({c:0,f:[k52,later(()=>now(now(now(now(now(now(k20)(k8))(k8))(k8))(later(()=>now(now(k22)(k8))(k49))))("Remove "))(x51)),later(()=>({c:0,f:[]})),later(()=>({c:0,f:[]})),"en"]}))]}))))(later(()=>({c:1,f:[later(()=>({c:0,f:[k53,"Remove card",later(()=>now(k54)(x53)),later(()=>({c:1,f:["Remove"]})),"en"]}))]})))))))(x54=>({c:0,f:[]})))); // Board.means
const k6=later(()=>x55=>x56=>x57=>x58=>x59=>x60=>now(now(now(now(now(now(k58)(x61=>now(x55)(x61)))(x56))(x62=>x63=>now(now(x57)(x62))(x63)))(x64=>x65=>x66=>now(now(now(x58)(x64))(x65))(x66)))(x67=>x68=>x69=>x70=>x71=>now(now(now(now(now(x59)(x67))(x68))(x69))(x70))(x71)))(x72=>x73=>now(now(x60)(x72))(x73))); // Board.means.match_8
const k7=later(()=>null); // Except
const k8=later(()=>null); // String
const k9=later(()=>x74=>x75=>x76=>x77=>x78=>now(now(now(now(now(k59)(x74))(x75))(x76))(x79=>now(x77)))(x80=>now(x78))); // ite
const k10=later(()=>null); // Eq
const k11=later(()=>now(k60)); // instDecidableEqString
const k12=later(()=>null); // Bool
const k13=later(()=>x81=>now(now(now(now(k61)(x82=>now(k12)))(k1))(k2))(x81)); // Bool.not
const k14=later(()=>x83=>now(now(now(k62)(k63))(k64))(x84=>now(now(k43)(later(()=>now(now(now(k10)(k8))(later(()=>now(k65)(x84))))(x83))))(later(()=>now(now(k11)(later(()=>now(k65)(x84))))(x83))))); // Board.isLane
const k15=later(()=>now(k66)); // instDecidableEqBool
const k16=later(()=>x85=>x86=>now(now(now(now(now(k67)(x85))(x87=>now(k12)))(x86))(x88=>now(k1)))(x89=>now(k2))); // Option.isSome
const k17=later(()=>null); // Board.Task
const k18=later(()=>x90=>x91=>now(now(now(k68)(k17))(x92=>now(now(k43)(later(()=>now(now(now(k10)(k8))(later(()=>now(k33)(x92))))(x91))))(later(()=>now(now(k11)(later(()=>now(k33)(x92))))(x91)))))(later(()=>now(k24)(x90)))); // Board.State.find
const k19=later(()=>x93=>field(x93,2)); // Ui.Tx.id
const k20=later(()=>x94=>x95=>x96=>x97=>field(x97,0)); // HAppend.hAppend
const k21=later(()=>null); // List
const k22=later(()=>x98=>x99=>({c:0,f:[x100=>x101=>now(now(now(now(k69)(x98))(x99))(x100))(x101)]})); // instHAppendOfAppend
const k23=later(()=>x102=>({c:0,f:[later(()=>now(k70)(x102))]})); // List.instAppend
const k24=later(()=>x103=>field(x103,0)); // Board.State.tasks
const k25=later(()=>x104=>field(x104,1)); // Ui.Tx.who
const k26=later(()=>x105=>x106=>x107=>x108=>now(now(now(now(k38)(x109=>now(now(k7)(k8))(k3)))(later(()=>now(now(k18)(x105))(x106))))(x110=>({c:0,f:["There is no such card"]})))(x111=>now(now(now(now(now(k9)(later(()=>now(now(k7)(k8))(k3))))(later(()=>now(now(now(k10)(k12))(later(()=>now(k13)(later(()=>now(x107)(x111))))))(k1))))(later(()=>now(now(k15)(later(()=>now(k13)(later(()=>now(x107)(x111))))))(k1))))(later(()=>({c:0,f:[k41]}))))(later(()=>({c:1,f:[later(()=>({c:0,f:[later(()=>now(now(now(now(k71)(k17))(k17))(x112=>now(now(now(now(now(k9)(k17))(later(()=>now(now(now(k10)(k8))(later(()=>now(k33)(x112))))(x106))))(later(()=>now(now(k11)(later(()=>now(k33)(x112))))(x106))))(later(()=>now(x108)(x112))))(x112)))(later(()=>now(k24)(x105))))]}))]}))))); // Board.change
const k27=later(()=>x113=>x114=>field(x114,0)); // BEq.beq
const k28=later(()=>x115=>x116=>field(x116,2)); // Std.PreorderPackage.toBEq
const k29=later(()=>x117=>x118=>field(x118,0)); // Std.LinearPreorderPackage.toPreorderPackage
const k30=later(()=>x119=>x120=>field(x120,0)); // Std.LinearOrderPackage.toLinearPreorderPackage
const k31=later(()=>now(now(k72)(k8))(later(()=>({c:0,f:[later(()=>({c:0,f:[later(()=>({c:0,f:[later(()=>now(now(k73)(later(()=>now(k74)(k8))))(k75)),later(()=>now(now(k73)(later(()=>now(now(k76)(k8))(later(()=>now(now(k73)(later(()=>now(k74)(k8))))(k75))))))(k77)),later(()=>(x121=>now(now(k73)(later(()=>now(k78)(k8))))(k79))(later(()=>now(now(k73)(later(()=>now(k74)(k8))))(k75)))),later(()=>(x122=>(x123=>now(now(k73)(later(()=>now(k80)(k8))))(later(()=>now(now(k81)(k8))(k11))))(later(()=>now(now(k73)(later(()=>now(now(k76)(k8))(later(()=>now(now(k73)(later(()=>now(k74)(k8))))(k75))))))(k77))))(later(()=>now(now(k73)(later(()=>now(k74)(k8))))(k75)))),k82,later(()=>(x124=>(x125=>(x126=>(x127=>now(now(k73)(later(()=>now(now(k83)(k8))(x126))))(k84))(k82))(later(()=>now(now(k73)(later(()=>now(k78)(k8))))(k79))))(later(()=>now(now(k73)(later(()=>now(now(k76)(k8))(later(()=>now(now(k73)(later(()=>now(k74)(k8))))(k75))))))(k77))))(later(()=>now(now(k73)(later(()=>now(k74)(k8))))(k75)))),k85,k86,k87]})),later(()=>(x128=>(x129=>now(now(k73)(later(()=>now(k88)(k8))))(k89))(later(()=>now(now(k73)(later(()=>now(now(k76)(k8))(later(()=>now(now(k73)(later(()=>now(k74)(k8))))(k75))))))(k77))))(later(()=>now(now(k73)(later(()=>now(k74)(k8))))(k75)))),k90,k91,k92]})),k93,later(()=>(x130=>(x131=>now(now(now(k94)(k8))(x130))(x131))(later(()=>now(now(k73)(later(()=>now(now(k76)(k8))(later(()=>now(now(k73)(later(()=>now(k74)(k8))))(k75))))))(k77))))(later(()=>now(now(k73)(later(()=>now(k74)(k8))))(k75)))),later(()=>(x132=>(x133=>now(now(now(k95)(k8))(x132))(x133))(later(()=>now(now(k73)(later(()=>now(now(k76)(k8))(later(()=>now(now(k73)(later(()=>now(k74)(k8))))(k75))))))(k77))))(later(()=>now(now(k73)(later(()=>now(k74)(k8))))(k75)))),k96,k97]})))); // String.instLinearOrderPackage
const k32=later(()=>x134=>field(x134,1)); // Board.Task.title
const k33=later(()=>x135=>field(x135,0)); // Board.Task.key
const k34=later(()=>x136=>field(x136,2)); // Board.Task.notes
const k35=later(()=>x137=>field(x137,4)); // Board.Task.by_
const k36=later(()=>x138=>x139=>now(now(now(now(k61)(x140=>now(k12)))(k2))(x139))(x138)); // Bool.and
const k37=later(()=>x141=>field(x141,3)); // Board.Task.lane
const k38=later(()=>x142=>x143=>x144=>x145=>now(now(now(now(now(k98)(k17))(x146=>now(x142)(x146)))(x143))(later(()=>now(x144)(k99))))(x147=>now(x145)(x147))); // Board.change.match_1
const k39=later(()=>x148=>x149=>x150=>now(k100)(later(()=>now(now(now(k10)(x148))(x149))(x150)))); // Ne
const k40=later(()=>x151=>x152=>({c:0,f:[later(()=>now(k13)(later(()=>now(now(k43)(x151))(x152)))),later(()=>now(now(k101)(x151))(x152))]})); // instDecidableNot
const k41=later(()=>"This card was changed before your edit arrived"); // Board.changed
const k42=later(()=>_=>p=>l=>now(list(items(l).filter(x=>now(now(p)(x)).c===1)))); // List.filter
const k43=later(()=>x153=>x154=>field(x154,0)); // Decidable.decide
const k44=later(()=>null); // Option
const k45=later(()=>null); // Ui.Sentence
const k46=later(()=>x155=>x156=>x157=>x158=>now(now(now(now(now(k98)(k8))(x159=>now(x155)(x159)))(x156))(later(()=>now(x158)(k99))))(x160=>now(x157)(x160))); // Board.means.match_1
const k47=later(()=>x161=>now(now(now(now(k102)(k63))(k8))(x162=>now(k103)(x162)))(later(()=>now(now(now(k68)(k63))(x163=>now(now(k43)(later(()=>now(now(now(k10)(k8))(later(()=>now(k65)(x163))))(x161))))(later(()=>now(now(k11)(later(()=>now(k65)(x163))))(x161)))))(k64)))); // Board.laneLabel
const k48=later(()=>({c:2,f:[]})); // Ui.PlaceKind.form
const k49=later(()=>({c:0,f:[x164=>x165=>now(now(k104)(x164))(x165)]})); // instAppendString
const k50=later(()=>x166=>x167=>x168=>x169=>x170=>now(now(now(now(now(k105)(k17))(x171=>now(now(x166)(x171))(x168)))(x167))(x172=>now(now(now(now(now(k105)(k8))(x173=>now(now(x166)(later(()=>({c:1,f:[x172]}))))(x173)))(x168))(x174=>now(now(x169)(x172))(x174)))(x175=>now(now(x170)(later(()=>({c:1,f:[x172]}))))(x168))))(x176=>now(now(x170)(x167))(x168))); // Board.means.match_3
const k51=later(()=>x177=>x178=>x179=>now(now(now(k106)(k17))(later(()=>now(k24)(x177))))(x180=>now(now(k43)(null))(later(()=>now(now(now(now(k107)(later(()=>now(now(now(k10)(k8))(later(()=>now(k32)(x180))))(x179))))(x181=>now(now(now(k10)(k8))(later(()=>now(k33)(x180))))(x178)))(later(()=>now(now(k11)(later(()=>now(k32)(x180))))(x179))))(x182=>now(now(k11)(later(()=>now(k33)(x180))))(x178)))))); // Board.State.only
const k52=later(()=>({c:0,f:[]})); // Ui.PlaceKind.action
const k53=later(()=>({c:3,f:[]})); // Ui.PlaceKind.sheet
const k54=later(()=>x183=>({c:1,f:[later(()=>({c:0,f:["Card",later(()=>now(k32)(x183))]})),later(()=>({c:1,f:[later(()=>({c:0,f:["In",later(()=>now(now(now(k108)(k8))(later(()=>now(k47)(later(()=>now(k37)(x183))))))(later(()=>now(k37)(x183))))]})),later(()=>({c:1,f:[later(()=>({c:0,f:["Its notes",later(()=>now(k34)(x183))]})),later(()=>({c:1,f:[later(()=>({c:0,f:["Its number",later(()=>now(k33)(x183))]})),later(()=>({c:0,f:[]}))]}))]}))]}))]})); // Board.Task.which
const k55=later(()=>x184=>x185=>x186=>x187=>now(now(now(now(now(k98)(k17))(x188=>now(x184)(x188)))(x185))(later(()=>now(x187)(k99))))(x189=>now(x186)(x189))); // Board.means.match_6
const k56=later(()=>null); // Or
const k57=later(()=>x190=>x191=>x192=>x193=>({c:0,f:[later(()=>now(now(k109)(later(()=>now(now(k43)(x190))(x192))))(later(()=>now(now(k43)(x191))(x193)))),later(()=>now(now(now(now(k110)(x190))(x191))(x192))(x193))]})); // instDecidableOr
const k58=later(()=>x194=>x195=>x196=>x197=>x198=>x199=>now(now(now(now(now(now(k111)(x194))(x200=>x201=>now(now(x196)(x200))(x201)))(x202=>x203=>x204=>now(now(now(x197)(x202))(x203))(x204)))(x205=>x206=>x207=>x208=>x209=>now(now(now(now(now(x198)(x205))(x206))(x207))(x208))(x209)))(x210=>x211=>now(now(x199)(x210))(x211)))(x195)); // Board.Command.casesOn
const k59=later(()=>x212=>x213=>x214=>x215=>x216=>now(now(now(now(now(k112)(x217=>null))(later(()=>now(now(k43)(x213))(x214))))(x216))(x215))(later(()=>now(now(k113)(x213))(x214)))); // dite
const k60=later(()=>a=>b=>decided(now(a)===now(b))); // String.decEq
const k61=later(()=>x218=>x219=>x220=>x221=>{const m=open(now(x221));switch(m.c){case 0:return now([x218,x219,x220].reduce((f,x)=>now(f)(x),r222));case 1:return now([x218,x219,x220].reduce((f,x)=>now(f)(x),r226));}return none();}); // Bool.rec
const k62=later(()=>_=>l=>p=>{for(l=now(l);l.c===1;l=now(l.f[1]))if(now(now(p)(l.f[0])).c===1)return bool(true);return bool(false);}); // List.any
const k63=later(()=>null); // Board.Lane
const k64=later(()=>({c:1,f:[later(()=>({c:0,f:["todo","To do"]})),later(()=>({c:1,f:[later(()=>({c:0,f:["doing","Doing"]})),later(()=>({c:1,f:[later(()=>({c:0,f:["review","Review"]})),later(()=>({c:1,f:[later(()=>({c:0,f:["done","Done"]})),later(()=>({c:0,f:[]}))]}))]}))]}))]})); // Board.lanes
const k65=later(()=>x230=>field(x230,0)); // Board.Lane.key
const k66=later(()=>x231=>x232=>({c:0,f:[later(()=>now(now(k114)(x231))(x232)),later(()=>now(now(k115)(x231))(x232))]})); // Bool.decEq
const k67=later(()=>x233=>x234=>x235=>x236=>x237=>now(now(now(now(now(k98)(x233))(x238=>now(x234)(x238)))(x235))(later(()=>now(x237)(k99))))(x239=>now(x236)(x239))); // Option.isSome.match_1
const k68=later(()=>_=>p=>l=>{for(l=now(l);l.c===1;l=now(l.f[1]))if(now(now(p)(l.f[0])).c===1)return {c:1,f:[l.f[0]]};return {c:0,f:[]};}); // List.find?
const k69=later(()=>x240=>x241=>field(x241,0)); // Append.append
const k70=later(()=>_=>a=>b=>now(items(a).reduceRight((r,x)=>({c:1,f:[x,r]}),b))); // List.append
const k71=later(()=>_=>_=>f=>l=>now(list(items(l).map(x=>later(()=>now(f)(x)))))); // List.map
const k72=later(()=>x242=>x243=>(x244=>(x245=>(x246=>(x247=>(x248=>({c:0,f:[x244,later(()=>now(now(k116)(x242))(x243)),x245,x246,x247,x248]}))(later(()=>now(now(k117)(x242))(x243))))(later(()=>now(now(k118)(x242))(x243))))(later(()=>now(now(k119)(x242))(x243))))(later(()=>now(now(k120)(x242))(x243))))(later(()=>now(now(k121)(x242))(later(()=>now(now(k122)(x242))(x243)))))); // Std.LinearOrderPackage.ofLE
const k73=later(()=>x249=>x250=>now(x250)); // inferInstance
const k74=later(()=>null); // LE
const k75=later(()=>({c:0,f:[k123]})); // String.instLE
const k76=later(()=>x251=>x252=>now(now(now(k124)(x251))(x251))(later(()=>now(now(k125)(x251))(x252)))); // DecidableLE
const k77=later(()=>x253=>x254=>({c:0,f:[later(()=>now(k13)(later(()=>now(now(k43)(later(()=>now(now(now(now(k126)(k8))(k79))(x254))(x253))))(later(()=>now(now(k84)(x254))(x253)))))),later(()=>now(now(k127)(x253))(x254))]})); // String.decLE
const k78=later(()=>null); // LT
const k79=later(()=>({c:0,f:[x255=>x256=>now(now(now(now(k126)(k128))(k129))(later(()=>now(k130)(x255))))(later(()=>now(k130)(x256)))]})); // String.instLT
const k80=later(()=>null); // BEq
const k81=later(()=>x257=>x258=>({c:0,f:[x259=>x260=>now(now(k43)(later(()=>now(now(now(k10)(x257))(x259))(x260))))(later(()=>now(now(x258)(x259))(x260)))]})); // instBEqOfDecidableEq
const k82=later(()=>null); // String.instLinearOrderPackage._proof_1
const k83=later(()=>x261=>x262=>now(now(now(k124)(x261))(x261))(later(()=>now(now(k126)(x261))(x262)))); // DecidableLT
const k84=later(()=>x263=>x264=>now(now(k131)(later(()=>now(k130)(x263))))(later(()=>now(k130)(x264)))); // String.decidableLT
const k85=later(()=>null); // String.instLinearOrderPackage._proof_2
const k86=later(()=>null); // String.instLinearOrderPackage._proof_10
const k87=later(()=>null); // String.instLinearOrderPackage._proof_3
const k88=later(()=>null); // Ord
const k89=later(()=>({c:0,f:[k132]})); // String.instOrd
const k90=later(()=>null); // String.instLinearOrderPackage._proof_4
const k91=later(()=>null); // String.instLinearOrderPackage._proof_5
const k92=later(()=>null); // String.instLinearOrderPackage._proof_6
const k93=later(()=>null); // String.instLinearOrderPackage._proof_7
const k94=later(()=>x265=>x266=>x267=>({c:0,f:[x268=>x269=>now(now(now(now(now(k9)(x265))(later(()=>now(now(now(now(k125)(x265))(x266))(x268))(x269))))(later(()=>now(now(x267)(x268))(x269))))(x268))(x269)]})); // Min.leftLeaningOfLE
const k95=later(()=>x270=>x271=>x272=>({c:0,f:[x273=>x274=>now(now(now(now(now(k9)(x270))(later(()=>now(now(now(now(k125)(x270))(x271))(x274))(x273))))(later(()=>now(now(x272)(x274))(x273))))(x273))(x274)]})); // Max.leftLeaningOfLE
const k96=later(()=>null); // String.instLinearOrderPackage._proof_8
const k97=later(()=>null); // String.instLinearOrderPackage._proof_9
const k98=later(()=>x275=>x276=>x277=>x278=>x279=>now(now(now(now(now(k133)(x275))(x276))(x278))(x280=>now(x279)(x280)))(x277)); // Option.casesOn
const k99=later(()=>now(k134)); // Unit.unit
const k100=later(()=>x281=>null); // Not
const k101=later(()=>null); // instDecidableNot._proof_1
const k102=later(()=>x282=>x283=>x284=>x285=>now(now(now(now(now(k135)(x282))(x286=>now(k44)(x283)))(x285))(x287=>({c:1,f:[later(()=>now(x284)(x287))]})))(x288=>({c:0,f:[]}))); // Option.map
const k103=later(()=>x289=>field(x289,1)); // Board.Lane.label
const k104=later(()=>a=>b=>now(a)+now(b)); // String.append
const k105=later(()=>x290=>x291=>x292=>x293=>now(now(now(now(now(k133)(x290))(x294=>null))(x295=>now(x295)(later(()=>now(now(now(k136)(later(()=>now(now(k137)(later(()=>now(now(now(k138)(k139))(1n))(later(()=>now(k140)(1n))))))(later(()=>now(now(k141)(2n))(0n))))))(later(()=>now(now(now(k138)(k139))(1n))(later(()=>now(k140)(1n))))))(later(()=>({c:0,f:[]})))))))(x296=>x297=>now(x293)(x296)))(x292)); // Board.means._sparseCasesOn_3
const k106=later(()=>_=>l=>p=>{for(l=now(l);l.c===1;l=now(l.f[1]))if(now(now(p)(l.f[0])).c===0)return bool(false);return bool(true);}); // List.all
const k107=later(()=>x298=>x299=>x300=>x301=>({c:0,f:[later(()=>now(now(now(now(now(k59)(k12))(x298))(x300))(x302=>now(now(k43)(later(()=>now(x299)(x302))))(later(()=>now(x301)(x302)))))(x303=>now(k1))),later(()=>now(now(now(now(k142)(x298))(x299))(x300))(x301))]})); // forall_prop_decidable
const k108=later(()=>x304=>x305=>x306=>now(now(now(now(now(k135)(x304))(x307=>now(x304)))(x305))(x308=>now(x308)))(x309=>now(x306))); // Option.getD
const k109=later(()=>x310=>x311=>now(now(now(now(k61)(x312=>now(k12)))(x311))(k1))(x310)); // Bool.or
const k110=later(()=>null); // instDecidableOr._proof_1
const k111=later(()=>x313=>x314=>x315=>x316=>x317=>x318=>{const m=open(now(x318));switch(m.c){case 0:return now([x313,x314,x315,x316,x317,m.f[0],m.f[1]].reduce((f,x)=>now(f)(x),r319));case 1:return now([x313,x314,x315,x316,x317,m.f[0],m.f[1],m.f[2]].reduce((f,x)=>now(f)(x),r327));case 2:return now([x313,x314,x315,x316,x317,m.f[0],m.f[1],m.f[2],m.f[3],m.f[4]].reduce((f,x)=>now(f)(x),r336));case 3:return now([x313,x314,x315,x316,x317,m.f[0],m.f[1]].reduce((f,x)=>now(f)(x),r347));}return none();}); // Board.Command.rec
const k112=later(()=>x355=>x356=>x357=>x358=>now(now(now(now(k61)(x355))(x357))(x358))(x356)); // Bool.casesOn
const k113=later(()=>null); // Decidable.reflects_decide
const k114=later(()=>x359=>x360=>now(now(now(now(k143)(x361=>now(k12)))(x360))(x362=>now(k13)(x359)))(x363=>now(x359))); // Bool.beq
const k115=later(()=>null); // Bool.decEq._proof_1
const k116=later(()=>null); // Std.LinearOrderPackage.ofLE._proof_3
const k117=later(()=>null); // Std.LinearOrderPackage.ofLE._proof_2
const k118=later(()=>null); // Std.LinearOrderPackage.ofLE._proof_1
const k119=later(()=>x364=>x365=>field(x365,3)); // Std.Packages.LinearOrderOfLEArgs.max
const k120=later(()=>x366=>x367=>field(x367,2)); // Std.Packages.LinearOrderOfLEArgs.min
const k121=later(()=>x368=>x369=>(x370=>(x371=>({c:0,f:[x370,x371,later(()=>now(now(k144)(x368))(x369)),later(()=>now(now(k145)(x368))(x369))]}))(later(()=>now(now(k146)(x368))(x369))))(later(()=>now(now(k147)(x368))(later(()=>now(now(k148)(x368))(x369)))))); // Std.LinearPreorderPackage.ofLE
const k122=later(()=>x372=>x373=>field(x373,0)); // Std.Packages.LinearOrderOfLEArgs.toLinearPreorderOfLEArgs
const k123=later(()=>x374=>x375=>now(k100)(later(()=>now(now(now(now(k126)(k8))(k79))(x375))(x374)))); // String.le
const k124=later(()=>x376=>x377=>x378=>null); // DecidableRel
const k125=later(()=>x379=>x380=>field(x380,0)); // LE.le
const k126=later(()=>x381=>x382=>field(x382,0)); // LT.lt
const k127=later(()=>null); // String.decLE._proof_1
const k128=later(()=>null); // ByteArray
const k129=later(()=>({c:0,f:[x383=>x384=>now(now(now(now(k126)(later(()=>now(k149)(k150))))(later(()=>now(now(k151)(k150))(k152))))(later(()=>now(k153)(x383))))(later(()=>now(k153)(x384)))]})); // ByteArray.instLT
const k130=later(()=>x385=>field(x385,0)); // String.toByteArray
const k131=later(()=>now(k154)); // ByteArray.instDecidableLT
const k132=later(()=>x386=>x387=>now(now(now(now(k155)(k128))(k156))(later(()=>now(k130)(x386))))(later(()=>now(k130)(x387)))); // String.compare
const k133=later(()=>x388=>x389=>x390=>x391=>x392=>{const m=open(now(x392));switch(m.c){case 0:return now([x388,x389,x390,x391].reduce((f,x)=>now(f)(x),r393));case 1:return now([x388,x389,x390,x391,m.f[0]].reduce((f,x)=>now(f)(x),r398));}return none();}); // Option.rec
const k134=later(()=>({c:0,f:[]})); // PUnit.unit
const k135=later(()=>x404=>x405=>x406=>x407=>x408=>now(now(now(now(now(k98)(x404))(x409=>now(x405)(x409)))(x406))(later(()=>now(x408)(k99))))(x410=>now(x407)(x410))); // Option.getD.match_1
const k136=later(()=>null); // Nat.ne_of_beq_eq_false
const k137=later(()=>a=>b=>((a,b)=>a&b)(now(a),now(b))); // Nat.land
const k138=later(()=>x411=>x412=>x413=>field(x413,0)); // OfNat.ofNat
const k139=later(()=>null); // Nat
const k140=later(()=>x414=>({c:0,f:[x414]})); // instOfNatNat
const k141=later(()=>a=>b=>((a,b)=>a>>b)(now(a),now(b))); // Nat.shiftRight
const k142=later(()=>null); // forall_prop_decidable._proof_1
const k143=later(()=>x415=>x416=>x417=>x418=>now(now(now(now(k112)(x419=>now(x415)(x419)))(x416))(later(()=>now(x417)(k99))))(later(()=>now(x418)(k99)))); // Bool.Internal.and.match_1
const k144=later(()=>null); // Std.LinearPreorderPackage.ofLE._proof_1
const k145=later(()=>null); // Std.Packages.LinearPreorderOfLEArgs.le_total
const k146=later(()=>x420=>x421=>field(x421,1)); // Std.Packages.LinearPreorderOfLEArgs.ord
const k147=later(()=>x422=>x423=>(x424=>(x425=>(x426=>(x427=>(x428=>({c:0,f:[x424,x425,x426,x427,x428,later(()=>now(now(k157)(x422))(x423)),later(()=>now(now(k158)(x422))(x423)),later(()=>now(now(k159)(x422))(x423))]}))(later(()=>now(now(k160)(x422))(x423))))(later(()=>now(now(k161)(x422))(x423))))(later(()=>now(now(k162)(x422))(x423))))(later(()=>now(now(k163)(x422))(x423))))(later(()=>now(now(k164)(x422))(x423)))); // Std.PreorderPackage.ofLE
const k148=later(()=>x429=>x430=>field(x430,0)); // Std.Packages.LinearPreorderOfLEArgs.toPreorderOfLEArgs
const k149=later(()=>null); // Array
const k150=later(()=>null); // UInt8
const k151=later(()=>x431=>x432=>({c:0,f:[x433=>x434=>now(now(now(now(k126)(later(()=>now(k21)(x431))))(later(()=>now(now(k165)(x431))(x432))))(later(()=>now(now(k166)(x431))(x433))))(later(()=>now(now(k166)(x431))(x434)))]})); // Array.instLT
const k152=later(()=>({c:0,f:[k167]})); // instLTUInt8
const k153=later(()=>x435=>field(x435,0)); // ByteArray.data
const k154=later(()=>x436=>x437=>now(now(now(now(k168)(later(()=>now(now(now(now(k126)(k128))(k129))(x436))(x437))))(later(()=>now(now(now(now(k126)(later(()=>now(k149)(k150))))(later(()=>now(now(k151)(k150))(k152))))(later(()=>now(k153)(x436))))(later(()=>now(k153)(x437))))))(later(()=>now(now(k169)(x436))(x437))))(later(()=>now(now(now(now(now(now(k170)(k150))(k171))(k152))(k172))(later(()=>now(k153)(x436))))(later(()=>now(k153)(x437)))))); // ByteArray.decidableLT
const k155=later(()=>x438=>x439=>field(x439,0)); // Ord.compare
const k156=later(()=>({c:0,f:[k173]})); // ByteArray.instOrd
const k157=later(()=>null); // Std.PreorderPackage.ofLE._proof_3
const k158=later(()=>x440=>x441=>field(x441,1)); // Std.Packages.PreorderOfLEArgs.decidableLE
const k159=later(()=>x442=>x443=>field(x443,5)); // Std.Packages.PreorderOfLEArgs.decidableLT
const k160=later(()=>null); // Std.PreorderPackage.ofLE._proof_2
const k161=later(()=>null); // Std.PreorderPackage.ofLE._proof_1
const k162=later(()=>x444=>x445=>field(x445,3)); // Std.Packages.PreorderOfLEArgs.beq
const k163=later(()=>x446=>x447=>field(x447,2)); // Std.Packages.PreorderOfLEArgs.lt
const k164=later(()=>x448=>x449=>field(x449,0)); // Std.Packages.PreorderOfLEArgs.le
const k165=later(()=>x450=>x451=>({c:0,f:[later(()=>now(now(k174)(x450))(x451))]})); // List.instLT
const k166=later(()=>x452=>x453=>field(x453,0)); // Array.toList
const k167=later(()=>x454=>x455=>now(now(now(now(k126)(later(()=>now(k175)(later(()=>now(now(now(k138)(k139))(8n))(later(()=>now(k140)(8n))))))))(later(()=>now(k176)(later(()=>now(now(now(k138)(k139))(8n))(later(()=>now(k140)(8n))))))))(later(()=>now(k177)(x454))))(later(()=>now(k177)(x455)))); // UInt8.lt
const k168=later(()=>x456=>x457=>x458=>x459=>now(now(now(now(k178)(x457))(x456))(x459))(x458)); // decidable_of_iff
const k169=later(()=>null); // ByteArray.data_lt_data
const k170=later(()=>x460=>x461=>x462=>x463=>x464=>x465=>now(now(now(now(k168)(later(()=>now(now(now(now(k126)(later(()=>now(k149)(x460))))(later(()=>now(now(k151)(x460))(x462))))(x464))(x465))))(later(()=>now(now(now(k10)(k12))(later(()=>now(now(now(now(now(k179)(x460))(later(()=>now(now(k81)(x460))(x461))))(x464))(x465))(x466=>x467=>now(now(k43)(later(()=>now(now(now(now(k126)(x460))(x462))(x466))(x467))))(later(()=>now(now(x463)(x466))(x467)))))))(k1))))(later(()=>now(now(now(now(now(now(k180)(x460))(x461))(x462))(x463))(x464))(x465))))(later(()=>now(now(k15)(later(()=>now(now(now(now(now(k179)(x460))(later(()=>now(now(k81)(x460))(x461))))(x464))(x465))(x468=>x469=>now(now(k43)(later(()=>now(now(now(now(k126)(x460))(x462))(x468))(x469))))(later(()=>now(now(x463)(x468))(x469)))))))(k1)))); // Array.instDecidableLTOfDecidableEq
const k171=later(()=>now(k181)); // instDecidableEqUInt8
const k172=later(()=>x470=>x471=>({c:0,f:[later(()=>now(now(k182)(later(()=>now(k183)(later(()=>now(now(k184)(later(()=>now(now(now(k138)(k139))(8n))(later(()=>now(k140)(8n))))))(later(()=>now(k177)(x470))))))))(later(()=>now(now(k184)(later(()=>now(now(now(k138)(k139))(8n))(later(()=>now(k140)(8n))))))(later(()=>now(k177)(x471)))))),later(()=>now(now(k185)(x470))(x471))]})); // UInt8.decLt
const k173=later(()=>x472=>x473=>now(now(now(now(k155)(later(()=>now(k149)(k150))))(later(()=>now(now(k186)(k150))(k187))))(later(()=>now(k153)(x472))))(later(()=>now(k153)(x473)))); // ByteArray.compare
const k174=later(()=>x474=>x475=>now(now(k188)(x474))(x476=>x477=>now(now(now(now(k126)(x474))(x475))(x476))(x477))); // List.lt
const k175=later(()=>null); // BitVec
const k176=later(()=>x478=>({c:0,f:[x479=>x480=>now(now(now(now(k126)(k139))(k189))(later(()=>now(now(k184)(x478))(x479))))(later(()=>now(now(k184)(x478))(x480)))]})); // instLTBitVec
const k177=later(()=>x481=>field(x481,0)); // UInt8.toBitVec
const k178=later(()=>x482=>x483=>x484=>x485=>({c:0,f:[later(()=>now(now(k43)(x482))(x484)),later(()=>now(now(now(now(k190)(x482))(x483))(x484))(x485))]})); // decidable_of_decidable_of_iff
const k179=later(()=>x486=>x487=>x488=>x489=>x490=>now(now(now(now(now(now(k191)(x486))(x487))(x488))(x489))(x490))(later(()=>now(now(now(k138)(k139))(0n))(later(()=>now(k140)(0n)))))); // Array.lex
const k180=later(()=>null); // Array.instDecidableLTOfDecidableEq._proof_1
const k181=later(()=>x491=>x492=>({c:0,f:[later(()=>now(now(k43)(later(()=>now(now(now(k10)(later(()=>now(k175)(later(()=>now(now(now(k138)(k139))(8n))(later(()=>now(k140)(8n))))))))(later(()=>now(k177)(x491))))(later(()=>now(k177)(x492))))))(later(()=>now(now(now(k192)(later(()=>now(now(now(k138)(k139))(8n))(later(()=>now(k140)(8n))))))(later(()=>now(k177)(x491))))(later(()=>now(k177)(x492)))))),later(()=>now(now(k193)(x491))(x492))]})); // UInt8.decEq
const k182=later(()=>a=>b=>((a,b)=>bool(a<=b))(now(a),now(b))); // Nat.ble
const k183=later(()=>n=>now(n)+1n); // Nat.succ
const k184=later(()=>x493=>x494=>now(now(k194)(later(()=>now(now(now(now(now(now(k195)(k139))(k139))(k139))(later(()=>now(now(now(k196)(k139))(k139))(later(()=>now(now(k197)(k139))(k198))))))(later(()=>now(now(now(k138)(k139))(2n))(later(()=>now(k140)(2n))))))(x493))))(later(()=>now(now(k199)(x493))(x494)))); // BitVec.toNat
const k185=later(()=>null); // UInt8.decLt._proof_1
const k186=later(()=>x495=>x496=>({c:0,f:[later(()=>now(now(k200)(x495))(later(()=>now(now(k155)(x495))(x496))))]})); // Array.instOrd
const k187=later(()=>({c:0,f:[x497=>x498=>now(now(now(now(now(now(k201)(k150))(x497))(x498))(k152))(later(()=>now(now(k172)(x497))(x498))))(k171)]})); // UInt8.instOrd
const k188=later(()=>null); // List.Lex
const k189=later(()=>({c:0,f:[k202]})); // instLTNat
const k190=later(()=>null); // decidable_of_decidable_of_iff._proof_1
const k191=later(()=>x499=>x500=>x501=>x502=>x503=>now(now(now(now(k203)(k139))(x504=>now(k12)))(x505=>now(now(now(now(now(now(k204)(k139))(k139))(k139))(later(()=>now(now(k205)(k139))(k206))))(later(()=>now(now(k207)(x499))(x501))))(x505)))(x506=>x507=>now(now(now(now(now(k59)(k12))(later(()=>now(now(now(now(k125)(k139))(k208))(later(()=>now(now(k207)(x499))(x501))))(x506))))(later(()=>now(now(k209)(later(()=>now(now(k207)(x499))(x501))))(x506))))(x508=>now(now(k43)(later(()=>now(now(now(now(k126)(k139))(k189))(x506))(later(()=>now(now(k207)(x499))(x502))))))(later(()=>now(now(k210)(x506))(later(()=>now(now(k207)(x499))(x502)))))))(x509=>now(now(now(now(now(k59)(k12))(later(()=>now(now(now(now(k125)(k139))(k208))(later(()=>now(now(k207)(x499))(x502))))(x506))))(later(()=>now(now(k209)(later(()=>now(now(k207)(x499))(x502))))(x506))))(x510=>now(k2)))(x511=>now(now(now(now(now(k59)(k12))(later(()=>now(now(now(k10)(k12))(later(()=>now(now(x503)(later(()=>now(now(now(now(now(now(now(now(k211)(later(()=>now(k149)(x499))))(k139))(x499))(x512=>x513=>now(now(now(now(k126)(k139))(k189))(x513))(later(()=>now(now(k207)(x499))(x512)))))(later(()=>now(k212)(x499))))(x501))(x506))(later(()=>now(now(now(now(now(k213)(x499))(x501))(x502))(x506))(x509))))))(later(()=>now(now(now(now(now(now(now(now(k211)(later(()=>now(k149)(x499))))(k139))(x499))(x514=>x515=>now(now(now(now(k126)(k139))(k189))(x515))(later(()=>now(now(k207)(x499))(x514)))))(later(()=>now(k212)(x499))))(x502))(x506))(later(()=>now(now(now(now(now(k214)(x499))(x501))(x502))(x506))(x511))))))))(k1))))(later(()=>now(now(k15)(later(()=>now(now(x503)(later(()=>now(now(now(now(now(now(now(now(k211)(later(()=>now(k149)(x499))))(k139))(x499))(x516=>x517=>now(now(now(now(k126)(k139))(k189))(x517))(later(()=>now(now(k207)(x499))(x516)))))(later(()=>now(k212)(x499))))(x501))(x506))(later(()=>now(now(now(now(now(k213)(x499))(x501))(x502))(x506))(x509))))))(later(()=>now(now(now(now(now(now(now(now(k211)(later(()=>now(k149)(x499))))(k139))(x499))(x518=>x519=>now(now(now(now(k126)(k139))(k189))(x519))(later(()=>now(now(k207)(x499))(x518)))))(later(()=>now(k212)(x499))))(x502))(x506))(later(()=>now(now(now(now(now(k214)(x499))(x501))(x502))(x506))(x511))))))))(k1))))(x520=>now(k1)))(x521=>now(now(now(now(now(k59)(k12))(later(()=>now(now(now(k10)(k12))(later(()=>now(now(now(now(k27)(x499))(x500))(later(()=>now(now(now(now(now(now(now(now(k211)(later(()=>now(k149)(x499))))(k139))(x499))(x522=>x523=>now(now(now(now(k126)(k139))(k189))(x523))(later(()=>now(now(k207)(x499))(x522)))))(later(()=>now(k212)(x499))))(x501))(x506))(later(()=>now(now(now(now(now(k213)(x499))(x501))(x502))(x506))(x509))))))(later(()=>now(now(now(now(now(now(now(now(k211)(later(()=>now(k149)(x499))))(k139))(x499))(x524=>x525=>now(now(now(now(k126)(k139))(k189))(x525))(later(()=>now(now(k207)(x499))(x524)))))(later(()=>now(k212)(x499))))(x502))(x506))(later(()=>now(now(now(now(now(k214)(x499))(x501))(x502))(x506))(x511))))))))(k1))))(later(()=>now(now(k15)(later(()=>now(now(now(now(k27)(x499))(x500))(later(()=>now(now(now(now(now(now(now(now(k211)(later(()=>now(k149)(x499))))(k139))(x499))(x526=>x527=>now(now(now(now(k126)(k139))(k189))(x527))(later(()=>now(now(k207)(x499))(x526)))))(later(()=>now(k212)(x499))))(x501))(x506))(later(()=>now(now(now(now(now(k213)(x499))(x501))(x502))(x506))(x509))))))(later(()=>now(now(now(now(now(now(now(now(k211)(later(()=>now(k149)(x499))))(k139))(x499))(x528=>x529=>now(now(now(now(k126)(k139))(k189))(x529))(later(()=>now(now(k207)(x499))(x528)))))(later(()=>now(k212)(x499))))(x502))(x506))(later(()=>now(now(now(now(now(k214)(x499))(x501))(x502))(x506))(x511))))))))(k1))))(x530=>now(now(x507)(later(()=>now(now(now(now(now(now(k215)(k139))(k139))(k139))(later(()=>now(now(k216)(k139))(k217))))(x506))(later(()=>now(now(now(k138)(k139))(1n))(later(()=>now(k140)(1n))))))))(later(()=>now(now(now(now(now(k218)(x499))(x501))(x502))(x506))(x509)))))(x531=>now(k2))))))); // Array.lex.go
const k192=later(()=>x532=>now(k219)(x532)); // instDecidableEqBitVec
const k193=later(()=>null); // UInt8.decEq._proof_1
const k194=later(()=>x533=>x534=>field(x534,0)); // Fin.val
const k195=later(()=>x535=>x536=>x537=>x538=>field(x538,0)); // HPow.hPow
const k196=later(()=>x539=>x540=>x541=>({c:0,f:[x542=>x543=>now(now(now(now(now(k220)(x539))(x540))(x541))(x542))(x543)]})); // instHPow
const k197=later(()=>x544=>x545=>({c:0,f:[x546=>x547=>now(now(now(now(k221)(x544))(x545))(x546))(x547)]})); // instPowNat
const k198=later(()=>({c:0,f:[k222]})); // instNatPowNat
const k199=later(()=>x548=>x549=>field(x549,0)); // BitVec.toFin
const k200=later(()=>x550=>x551=>x552=>x553=>now(now(now(now(now(k223)(x550))(x551))(x552))(x553))(later(()=>now(now(now(k138)(k139))(0n))(later(()=>now(k140)(0n)))))); // Array.compareLex
const k201=later(()=>x554=>x555=>x556=>x557=>x558=>x559=>now(now(now(now(now(k9)(k224))(later(()=>now(now(now(now(k126)(x554))(x557))(x555))(x556))))(x558))(k225))(later(()=>now(now(now(now(now(k9)(k224))(later(()=>now(now(now(k10)(x554))(x555))(x556))))(later(()=>now(now(x559)(x555))(x556))))(k226))(k227)))); // compareOfLessAndEq
const k202=later(()=>x560=>x561=>now(now(k228)(later(()=>now(k183)(x560))))(x561)); // Nat.lt
const k203=later(()=>x562=>x563=>x564=>x565=>x566=>now(now(now(now(now(now(now(k229)(x562))(x563))(x564))(x565))(later(()=>now(k230)(later(()=>now(now(now(now(now(now(k215)(k139))(k139))(k139))(later(()=>now(now(k216)(k139))(k217))))(later(()=>now(x564)(x566))))(later(()=>now(now(now(k138)(k139))(1n))(later(()=>now(k140)(1n))))))))))(x566))(later(()=>now(now(now(k231)(x562))(x564))(x566)))); // WellFounded.Nat.fix
const k204=later(()=>x567=>x568=>x569=>x570=>field(x570,0)); // HSub.hSub
const k205=later(()=>x571=>x572=>({c:0,f:[x573=>x574=>now(now(now(now(k232)(x571))(x572))(x573))(x574)]})); // instHSub
const k206=later(()=>({c:0,f:[k233]})); // instSubNat
const k207=later(()=>x575=>x576=>now(now(k234)(x575))(later(()=>now(now(k166)(x575))(x576)))); // Array.size
const k208=later(()=>({c:0,f:[k228]})); // instLENat
const k209=later(()=>a=>b=>((a,b)=>decided(a<=b))(now(a),now(b))); // Nat.decLe
const k210=later(()=>a=>b=>((a,b)=>decided(a<b))(now(a),now(b))); // Nat.decLt
const k211=later(()=>x577=>x578=>x579=>x580=>x581=>field(x581,0)); // GetElem.getElem
const k212=later(()=>x582=>({c:0,f:[x583=>x584=>x585=>now(now(now(now(k235)(x582))(x583))(x584))(x585)]})); // Array.instGetElemNatLtSize
const k213=later(()=>null); // Array.lex._proof_2
const k214=later(()=>null); // Array.lex._proof_4
const k215=later(()=>x586=>x587=>x588=>x589=>field(x589,0)); // HAdd.hAdd
const k216=later(()=>x590=>x591=>({c:0,f:[x592=>x593=>now(now(now(now(k236)(x590))(x591))(x592))(x593)]})); // instHAdd
const k217=later(()=>({c:0,f:[k237]})); // instAddNat
const k218=later(()=>null); // Array.lex.go._proof_1
const k219=later(()=>x594=>x595=>x596=>({c:0,f:[later(()=>now(now(k43)(later(()=>now(now(now(k10)(later(()=>now(k238)(later(()=>now(now(now(now(now(now(k195)(k139))(k139))(k139))(later(()=>now(now(now(k196)(k139))(k139))(later(()=>now(now(k197)(k139))(k198))))))(later(()=>now(now(now(k138)(k139))(2n))(later(()=>now(k140)(2n))))))(x594))))))(later(()=>now(now(k199)(x594))(x595))))(later(()=>now(now(k199)(x594))(x596))))))(later(()=>now(now(now(k239)(later(()=>now(now(now(now(now(now(k195)(k139))(k139))(k139))(later(()=>now(now(now(k196)(k139))(k139))(later(()=>now(now(k197)(k139))(k198))))))(later(()=>now(now(now(k138)(k139))(2n))(later(()=>now(k140)(2n))))))(x594))))(later(()=>now(now(k199)(x594))(x595))))(later(()=>now(now(k199)(x594))(x596)))))),later(()=>now(now(now(k240)(x594))(x595))(x596))]})); // BitVec.decEq
const k220=later(()=>x597=>x598=>x599=>field(x599,0)); // Pow.pow
const k221=later(()=>x600=>x601=>field(x601,0)); // NatPow.pow
const k222=later(()=>a=>b=>((a,b)=>a**b)(now(a),now(b))); // Nat.pow
const k223=later(()=>x602=>x603=>x604=>x605=>now(now(now(now(k203)(k139))(x606=>now(k224)))(x607=>now(now(now(now(now(now(k204)(k139))(k139))(k139))(later(()=>now(now(k205)(k139))(k206))))(later(()=>now(now(k207)(x602))(x604))))(x607)))(x608=>x609=>now(now(now(now(now(k59)(k224))(later(()=>now(now(now(now(k125)(k139))(k208))(later(()=>now(now(k207)(x602))(x604))))(x608))))(later(()=>now(now(k209)(later(()=>now(now(k207)(x602))(x604))))(x608))))(x610=>now(now(now(now(now(k59)(k224))(later(()=>now(now(now(now(k125)(k139))(k208))(later(()=>now(now(k207)(x602))(x605))))(x608))))(later(()=>now(now(k209)(later(()=>now(now(k207)(x602))(x605))))(x608))))(x611=>now(k226)))(x612=>now(k225))))(x613=>now(now(now(now(now(k59)(k224))(later(()=>now(now(now(now(k125)(k139))(k208))(later(()=>now(now(k207)(x602))(x605))))(x608))))(later(()=>now(now(k209)(later(()=>now(now(k207)(x602))(x605))))(x608))))(x614=>now(k227)))(x615=>now(now(now(now(now(k241)(x616=>now(k224)))(later(()=>now(now(x603)(later(()=>now(now(now(now(now(now(now(now(k211)(later(()=>now(k149)(x602))))(k139))(x602))(x617=>x618=>now(now(now(now(k126)(k139))(k189))(x618))(later(()=>now(now(k207)(x602))(x617)))))(later(()=>now(k212)(x602))))(x604))(x608))(later(()=>now(now(now(now(now(k242)(x602))(x604))(x605))(x608))(x613))))))(later(()=>now(now(now(now(now(now(now(now(k211)(later(()=>now(k149)(x602))))(k139))(x602))(x619=>x620=>now(now(now(now(k126)(k139))(k189))(x620))(later(()=>now(now(k207)(x602))(x619)))))(later(()=>now(k212)(x602))))(x605))(x608))(later(()=>now(now(now(now(now(k243)(x602))(x604))(x605))(x608))(x615))))))))(x621=>now(k225)))(x622=>now(now(x609)(later(()=>now(now(now(now(now(now(k215)(k139))(k139))(k139))(later(()=>now(now(k216)(k139))(k217))))(x608))(later(()=>now(now(now(k138)(k139))(1n))(later(()=>now(k140)(1n))))))))(later(()=>now(now(now(now(now(k244)(x602))(x604))(x605))(x608))(x613)))))(x623=>now(k227)))))); // Array.compareLex.go
const k224=later(()=>null); // Ordering
const k225=later(()=>({c:0,f:[]})); // Ordering.lt
const k226=later(()=>({c:1,f:[]})); // Ordering.eq
const k227=later(()=>({c:2,f:[]})); // Ordering.gt
const k228=later(()=>null); // Nat.le
const k229=later(()=>x624=>x625=>x626=>x627=>x628=>now(now(now(now(k245)(x629=>null))(x630=>x631=>now(now(k246)(later(()=>now(x625)(x630))))(later(()=>now(now(now(now(k247)(x624))(x626))(x630))(x631)))))(x632=>x633=>x634=>x635=>now(now(x627)(x634))(x636=>x637=>now(now(x633)(x636))(later(()=>now(now(now(now(now(now(now(k248)(x624))(x626))(x632))(x634))(x635))(x636))(x637))))))(x628)); // WellFounded.Nat.fix.go
const k230=later(()=>x638=>now(now(now(now(now(k9)(k139))(later(()=>now(now(now(k10)(k12))(later(()=>now(now(k249)(x638))(x638))))(k1))))(later(()=>now(now(k15)(later(()=>now(now(k249)(x638))(x638))))(k1))))(x638))(x638)); // WellFounded.Nat.eager
const k231=later(()=>null); // WellFounded.Nat.fix._proof_2
const k232=later(()=>x639=>x640=>field(x640,0)); // Sub.sub
const k233=later(()=>a=>b=>((a,b)=>a<b?0n:a-b)(now(a),now(b))); // Nat.sub
const k234=later(()=>_=>l=>BigInt(items(l).length)); // List.length
const k235=later(()=>x641=>x642=>x643=>x644=>now(now(now(k250)(x641))(later(()=>now(now(k166)(x641))(x642))))(later(()=>({c:0,f:[x643,x644]})))); // Array.getInternal
const k236=later(()=>x645=>x646=>field(x646,0)); // Add.add
const k237=later(()=>a=>b=>((a,b)=>a+b)(now(a),now(b))); // Nat.add
const k238=later(()=>null); // Fin
const k239=later(()=>x647=>x648=>x649=>({c:0,f:[later(()=>now(now(k43)(later(()=>now(now(now(k10)(k139))(later(()=>now(now(k194)(x647))(x648))))(later(()=>now(now(k194)(x647))(x649))))))(later(()=>now(now(k251)(later(()=>now(now(k194)(x647))(x648))))(later(()=>now(now(k194)(x647))(x649)))))),later(()=>now(now(now(k252)(x647))(x648))(x649))]})); // instDecidableEqFin
const k240=later(()=>null); // BitVec.decEq._proof_1
const k241=later(()=>x650=>x651=>x652=>x653=>x654=>now(now(now(now(now(k253)(x655=>now(x650)(x655)))(x651))(later(()=>now(x652)(k99))))(later(()=>now(x653)(k99))))(later(()=>now(x654)(k99)))); // Array.compareLex.match_1
const k242=later(()=>null); // Array.compareLex._proof_4
const k243=later(()=>null); // Array.compareLex._proof_6
const k244=later(()=>null); // Array.compareLex.go._proof_1
const k245=later(()=>x656=>x657=>x658=>x659=>{const m=open(now(x659));switch(m.c){case 0:return now([x656,x657,x658].reduce((f,x)=>now(f)(x),r660));case 1:return now([x656,x657,x658,m.f[0]].reduce((f,x)=>now(f)(x),r664));}return none();}); // Nat.rec
const k246=later(()=>x669=>x670=>now(now(k254)(x671=>now(x669)))(x670)); // False.elim
const k247=later(()=>null); // WellFounded.Nat.fix.go._proof_1
const k248=later(()=>null); // WellFounded.Nat.fix._proof_1
const k249=later(()=>a=>b=>((a,b)=>bool(a===b))(now(a),now(b))); // Nat.beq
const k250=later(()=>x672=>x673=>x674=>now(now(now(now(now(k255)(x672))(x675=>null))(x673))(later(()=>now(k256)(x672))))(x674)); // List.get
const k251=later(()=>now(k257)); // instDecidableEqNat
const k252=later(()=>null); // instDecidableEqFin._proof_1
const k253=later(()=>x676=>x677=>x678=>x679=>x680=>now(now(now(now(now(k258)(x676))(x678))(x679))(x680))(x677)); // Ordering.casesOn
const k254=later(()=>x681=>x682=>none()); // False.rec
const k255=later(()=>x683=>x684=>x685=>x686=>field(later(()=>now(now(now(now(k259)(x683))(x684))(x685))(x686)),0)); // List.brecOn
const k256=later(()=>x687=>x688=>x689=>x690=>now(now(now(now(now(now(now(k260)(x687))(x691=>x692=>null))(x688))(x690))(x693=>x694=>x695=>x696=>now(x693)))(x697=>x698=>x699=>x700=>x701=>field(x701,0)(later(()=>({c:0,f:[x699,later(()=>now(now(now(k261)(later(()=>now(k183)(x699))))(later(()=>now(now(k234)(x687))(x698))))(x700))]})))))(x689)); // List.get._f
const k257=later(()=>a=>b=>((a,b)=>decided(a===b))(now(a),now(b))); // Nat.decEq
const k258=later(()=>x702=>x703=>x704=>x705=>x706=>{const m=open(now(x706));switch(m.c){case 0:return now([x702,x703,x704,x705].reduce((f,x)=>now(f)(x),r707));case 1:return now([x702,x703,x704,x705].reduce((f,x)=>now(f)(x),r712));case 2:return now([x702,x703,x704,x705].reduce((f,x)=>now(f)(x),r717));}return none();}); // Ordering.rec
const k259=later(()=>x722=>x723=>x724=>x725=>now(now(now(now(now(k262)(x722))(x726=>now(now(k263)(later(()=>now(x723)(x726))))(later(()=>now(now(now(k264)(x722))(x723))(x726)))))(later(()=>({c:0,f:[later(()=>now(now(x725)(later(()=>({c:0,f:[]}))))(k134)),k134]}))))(x727=>x728=>x729=>({c:0,f:[later(()=>now(now(x725)(later(()=>({c:1,f:[x727,x728]}))))(x729)),x729]})))(x724)); // List.brecOn.go
const k260=later(()=>x730=>x731=>x732=>x733=>x734=>x735=>now(now(now(now(now(now(k265)(x730))(x736=>null))(x732))(x737=>now(now(k246)(later(()=>now(now(x731)(later(()=>({c:0,f:[]}))))(x737))))(later(()=>now(now(now(now(k266)(later(()=>now(now(k234)(x730))(later(()=>({c:0,f:[]}))))))(x738=>now(k267)))(x737))(x739=>x740=>now(now(now(now(now(now(now(now(k268)(later(()=>now(k183)(x739))))(x741=>x742=>null))(later(()=>now(now(k234)(x730))(later(()=>({c:0,f:[]}))))))(x740))(x743=>now(now(k246)(null))(later(()=>now(now(now(now(now(k269)(k139))(k270))(0n))(later(()=>now(k183)(x739))))(x743)))))(x744=>x745=>x746=>now(now(k246)(null))(later(()=>now(now(now(now(now(k269)(k139))(k270))(0n))(later(()=>now(k183)(x744))))(x746)))))(later(()=>({c:0,f:[]}))))(later(()=>({c:0,f:[]}))))))))(x747=>x748=>x749=>now(now(now(now(k266)(later(()=>now(now(k234)(x730))(later(()=>({c:1,f:[x747,x748]}))))))(x750=>now(now(x731)(later(()=>({c:1,f:[x747,x748]}))))(x750)))(x749))(x751=>x752=>now(now(now(now(now(k271)(x753=>null))(x751))(x754=>now(now(now(x734)(x747))(x748))(x754)))(x755=>x756=>now(now(now(now(x735)(x747))(x748))(x755))(x756)))(x752))))(x733)); // List.get.match_1
const k261=later(()=>null); // Nat.le_of_succ_le_succ
const k262=later(()=>x757=>x758=>x759=>x760=>x761=>{const m=open(now(x761));switch(m.c){case 0:return now([x757,x758,x759,x760].reduce((f,x)=>now(f)(x),r762));case 1:return now([x757,x758,x759,x760,m.f[0],m.f[1]].reduce((f,x)=>now(f)(x),r767));}return none();}); // List.rec
const k263=later(()=>null); // PProd
const k264=later(()=>x774=>x775=>x776=>now(now(now(now(now(k262)(x774))(x777=>null))(k272))(x778=>x779=>x780=>now(now(k263)(later(()=>now(x775)(x779))))(x780)))(x776)); // List.below
const k265=later(()=>x781=>x782=>x783=>x784=>x785=>now(now(now(now(now(k262)(x781))(x782))(x784))(x786=>x787=>x788=>now(now(x785)(x786))(x787)))(x783)); // List.casesOn
const k266=later(()=>x789=>x790=>x791=>x792=>now(now(now(now(k273)(x789))(x790))(x793=>x794=>now(now(x792)(x793))(x794)))(x791)); // Fin.casesOn
const k267=later(()=>null); // False
const k268=later(()=>x795=>x796=>x797=>x798=>x799=>x800=>now(now(now(now(now(now(k274)(x795))(x796))(x799))(x801=>x802=>x803=>now(now(x800)(x801))(x802)))(x797))(x798)); // Nat.le.casesOn
const k269=later(()=>null); // noConfusion_of_Nat
const k270=later(()=>x804=>now(now(now(now(k271)(x805=>now(k139)))(x804))(0n))(x806=>1n)); // Nat.ctorIdx
const k271=later(()=>x807=>x808=>x809=>x810=>now(now(now(now(k245)(x807))(x809))(x811=>x812=>now(x810)(x811)))(x808)); // Nat.casesOn
const k272=later(()=>null); // PUnit
const k273=later(()=>x813=>x814=>x815=>x816=>{const m=open(now(x816));switch(m.c){case 0:return now([x813,x814,x815,m.f[0],m.f[1]].reduce((f,x)=>now(f)(x),r817));}return none();}); // Fin.rec
const k274=later(()=>x823=>x824=>x825=>x826=>x827=>x828=>none()); // Nat.le.rec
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
