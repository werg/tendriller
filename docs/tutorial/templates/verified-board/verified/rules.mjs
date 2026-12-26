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
const forms = {"Ui.Rules":[["mk",3]],"Ui.World":[["mk",3]],"Ui.Tx":[["mk",4]],"Except":[["error",1],["ok",1]]}, kinds = {"Board.State":{"fields":[["tasks",{"list":{"kind":"Board.Task"}}]]},"Board.Task":{"fields":[["key","text"],["title","text"],["notes","text"],["lane","text"],["by_","text"]]},"Board.Command":{"cases":[["add",["text","text"]],["move",["text","text","text"]],["write",["text","text","text","text"]],["remove",["text","text"]]],"plain":false}}, plainForms = {"state":{"kind":"Board.State"},"command":{"kind":"Board.Command"}};
const bool = b => now(b ? k1 : k2), decided = b => ({ c: 0, f: [bool(b), null] });
const r206=later(()=>x207=>x208=>x209=>now(x208));
const r210=later(()=>x211=>x212=>x213=>now(x213));
const r290=later(()=>x291=>x292=>x293=>x294=>x295=>x296=>x297=>now(now(x292)(x296))(x297));
const r298=later(()=>x299=>x300=>x301=>x302=>x303=>x304=>x305=>x306=>now(now(now(x301)(x304))(x305))(x306));
const r307=later(()=>x308=>x309=>x310=>x311=>x312=>x313=>x314=>x315=>x316=>now(now(now(now(x311)(x313))(x314))(x315))(x316));
const r317=later(()=>x318=>x319=>x320=>x321=>x322=>x323=>x324=>now(now(x322)(x323))(x324));
const r339=later(()=>x340=>x341=>x342=>x343=>now(x342));
const r344=later(()=>x345=>x346=>x347=>x348=>x349=>now(x348)(x349));
const r638=later(()=>x639=>x640=>x641=>now(x640));
const r642=later(()=>x643=>x644=>x645=>x646=>now(now(x645)(x646))(later(()=>now(now(now(now(k245)(x643))(x644))(x645))(x646))));
const r685=later(()=>x686=>x687=>x688=>x689=>now(x687));
const r690=later(()=>x691=>x692=>x693=>x694=>now(x693));
const r695=later(()=>x696=>x697=>x698=>x699=>now(x699));
const r740=later(()=>x741=>x742=>x743=>x744=>now(x743));
const r745=later(()=>x746=>x747=>x748=>x749=>x750=>x751=>now(now(now(x749)(x750))(x751))(later(()=>now(now(now(now(now(k260)(x746))(x747))(x748))(x749))(x751))));
const r795=later(()=>x796=>x797=>x798=>x799=>x800=>now(now(x798)(x799))(x800));
const k0=later(()=>({c:0,f:[later(()=>({c:0,f:[k3,k4,k5]})),later(()=>({c:0,f:[later(()=>({c:0,f:[]}))]})),x0=>x1=>x2=>now(now(now(now(now(now(k6)(x3=>now(now(k7)(k8))(k3)))(x2))(x4=>x5=>now(now(now(now(now(k9)(later(()=>now(now(k7)(k8))(k3))))(later(()=>now(now(now(k10)(k8))(x4))(""))))(later(()=>now(now(k11)(x4))(""))))(later(()=>({c:0,f:["A card needs a title"]}))))(later(()=>now(now(now(now(now(k9)(later(()=>now(now(k7)(k8))(k3))))(later(()=>now(now(now(k10)(k12))(later(()=>now(k13)(later(()=>now(k14)(x5))))))(k1))))(later(()=>now(now(k15)(later(()=>now(k13)(later(()=>now(k14)(x5))))))(k1))))(later(()=>({c:0,f:["There is no such lane"]}))))(later(()=>now(now(now(now(now(k9)(later(()=>now(now(k7)(k8))(k3))))(later(()=>now(now(now(k10)(k12))(later(()=>now(now(k16)(k17))(later(()=>now(now(k18)(x0))(later(()=>now(k19)(x1))))))))(k1))))(later(()=>now(now(k15)(later(()=>now(now(k16)(k17))(later(()=>now(now(k18)(x0))(later(()=>now(k19)(x1))))))))(k1))))(later(()=>({c:0,f:["That card is there"]}))))(later(()=>({c:1,f:[later(()=>({c:0,f:[later(()=>now(now(now(now(now(now(k20)(later(()=>now(k21)(k17))))(later(()=>now(k21)(k17))))(later(()=>now(k21)(k17))))(later(()=>now(now(k22)(later(()=>now(k21)(k17))))(later(()=>now(k23)(k17))))))(later(()=>now(k24)(x0))))(later(()=>({c:1,f:[later(()=>({c:0,f:[later(()=>now(k19)(x1)),x4,"",x5,later(()=>now(k25)(x1))]})),later(()=>({c:0,f:[]}))]}))))]}))]})))))))))(x6=>x7=>x8=>now(now(now(now(now(k9)(later(()=>now(now(k7)(k8))(k3))))(later(()=>now(now(now(k10)(k12))(later(()=>now(k14)(x8))))(k1))))(later(()=>now(now(k15)(later(()=>now(k14)(x8))))(k1))))(later(()=>now(now(now(now(k26)(x0))(x6))(x7))(x9=>({c:0,f:[later(()=>now(k27)(x9)),later(()=>now(k28)(x9)),later(()=>now(k29)(x9)),x8,later(()=>now(k30)(x9))]})))))(later(()=>({c:0,f:["There is no such lane"]})))))(x10=>x11=>x12=>x13=>now(now(now(now(now(k9)(later(()=>now(now(k7)(k8))(k3))))(later(()=>now(now(now(k10)(k8))(x12))(""))))(later(()=>now(now(k11)(x12))(""))))(later(()=>({c:0,f:["A card needs a title"]}))))(later(()=>now(now(now(now(k26)(x0))(x10))(x11))(x14=>({c:0,f:[later(()=>now(k27)(x14)),x12,x13,later(()=>now(k31)(x14)),later(()=>now(k30)(x14))]}))))))(x15=>x16=>now(now(now(now(k32)(x17=>now(now(k7)(k8))(k3)))(later(()=>now(now(k18)(x0))(x15))))(x18=>({c:0,f:["There is no such card"]})))(x19=>now(now(now(now(now(k9)(later(()=>now(now(k7)(k8))(k3))))(later(()=>now(now(now(k33)(k8))(later(()=>now(k28)(x19))))(x16))))(later(()=>now(now(k34)(later(()=>now(now(now(k10)(k8))(later(()=>now(k28)(x19))))(x16))))(later(()=>now(now(k11)(later(()=>now(k28)(x19))))(x16))))))(later(()=>({c:0,f:["This card was changed before your edit arrived"]}))))(later(()=>now(now(now(now(now(k9)(later(()=>now(now(k7)(k8))(k3))))(later(()=>now(now(now(k10)(k8))(later(()=>now(k30)(x19))))(later(()=>now(k25)(x1))))))(later(()=>now(now(k11)(later(()=>now(k30)(x19))))(later(()=>now(k25)(x1))))))(later(()=>({c:1,f:[later(()=>({c:0,f:[later(()=>now(now(now(k35)(k17))(x20=>now(now(k36)(later(()=>now(now(now(k33)(k8))(later(()=>now(k27)(x20))))(x15))))(later(()=>now(now(k34)(later(()=>now(now(now(k10)(k8))(later(()=>now(k27)(x20))))(x15))))(later(()=>now(now(k11)(later(()=>now(k27)(x20))))(x15)))))))(later(()=>now(k24)(x0))))]}))]}))))(later(()=>({c:0,f:["Only whoever wrote a card can remove it"]})))))))]})); // Board.rules
const k1=later(()=>({c:1,f:[]})); // Bool.true
const k2=later(()=>({c:0,f:[]})); // Bool.false
const k3=later(()=>null); // Board.State
const k4=later(()=>null); // Board.Command
const k5=later(()=>x21=>x22=>x23=>now(now(now(now(now(now(k6)(x24=>now(k37)(k38)))(x23))(x25=>x26=>now(now(now(now(k39)(x27=>now(k37)(k38)))(later(()=>now(k40)(x26))))(x28=>now(now(now(now(now(k9)(later(()=>now(k37)(k38))))(later(()=>now(now(now(k10)(k12))(later(()=>now(now(k41)(later(()=>now(now(k36)(later(()=>now(now(now(k33)(k8))(x25))(""))))(later(()=>now(now(k34)(later(()=>now(now(now(k10)(k8))(x25))(""))))(later(()=>now(now(k11)(x25))(""))))))))(later(()=>now(k42)(x25))))))(k1))))(later(()=>now(now(k15)(later(()=>now(now(k41)(later(()=>now(now(k36)(later(()=>now(now(now(k33)(k8))(x25))(""))))(later(()=>now(now(k34)(later(()=>now(now(now(k10)(k8))(x25))(""))))(later(()=>now(now(k11)(x25))(""))))))))(later(()=>now(k42)(x25))))))(k1))))(later(()=>({c:1,f:[later(()=>({c:0,f:[k43,"New card",later(()=>({c:1,f:[later(()=>({c:0,f:["Title",x25]})),later(()=>({c:1,f:[later(()=>({c:0,f:["Lane",x28]})),later(()=>({c:0,f:[]}))]}))]})),later(()=>({c:1,f:[later(()=>now(now(now(now(now(now(k20)(k8))(k8))(k8))(later(()=>now(now(k22)(k8))(k44))))("Add to "))(x28))]})),"en"]}))]}))))(later(()=>({c:0,f:[]})))))(x29=>({c:0,f:[]}))))(x30=>x31=>x32=>now(now(now(now(now(k45)(x33=>x34=>now(k37)(k38)))(later(()=>now(now(k18)(x21))(x30))))(later(()=>now(k40)(x32))))(x35=>x36=>now(now(now(now(now(k9)(later(()=>now(k37)(k38))))(later(()=>now(now(now(k10)(k12))(later(()=>now(now(now(now(k46)(k8))(later(()=>now(now(k47)(k8))(later(()=>now(now(k48)(k8))(later(()=>now(now(k49)(k8))(k50))))))))(later(()=>now(k28)(x35))))(x31))))(k1))))(later(()=>now(now(k15)(later(()=>now(now(now(now(k46)(k8))(later(()=>now(now(k47)(k8))(later(()=>now(now(k48)(k8))(later(()=>now(now(k49)(k8))(k50))))))))(later(()=>now(k28)(x35))))(x31))))(k1))))(later(()=>({c:1,f:[later(()=>({c:0,f:[k51,"Move card",later(()=>({c:1,f:[later(()=>({c:0,f:["Card",x31]})),later(()=>({c:1,f:[later(()=>({c:0,f:["ID",x30]})),later(()=>({c:1,f:[later(()=>({c:0,f:["To lane",x36]})),later(()=>({c:0,f:[]}))]}))]}))]})),later(()=>({c:0,f:[]})),"en"]}))]}))))(later(()=>({c:0,f:[]})))))(x37=>x38=>({c:0,f:[]}))))(x39=>x40=>x41=>x42=>now(now(now(now(k52)(x43=>now(k37)(k38)))(later(()=>now(now(k18)(x21))(x39))))(x44=>now(now(now(now(now(k9)(later(()=>now(k37)(k38))))(later(()=>now(now(now(k10)(k12))(later(()=>now(now(k41)(later(()=>now(now(k41)(later(()=>now(now(k41)(later(()=>now(now(now(now(k46)(k8))(later(()=>now(now(k47)(k8))(later(()=>now(now(k48)(k8))(later(()=>now(now(k49)(k8))(k50))))))))(later(()=>now(k28)(x44))))(x40))))(later(()=>now(now(k36)(later(()=>now(now(now(k33)(k8))(x41))(""))))(later(()=>now(now(k34)(later(()=>now(now(now(k10)(k8))(x41))(""))))(later(()=>now(now(k11)(x41))(""))))))))))(later(()=>now(k42)(x41))))))(later(()=>now(k42)(x42))))))(k1))))(later(()=>now(now(k15)(later(()=>now(now(k41)(later(()=>now(now(k41)(later(()=>now(now(k41)(later(()=>now(now(now(now(k46)(k8))(later(()=>now(now(k47)(k8))(later(()=>now(now(k48)(k8))(later(()=>now(now(k49)(k8))(k50))))))))(later(()=>now(k28)(x44))))(x40))))(later(()=>now(now(k36)(later(()=>now(now(now(k33)(k8))(x41))(""))))(later(()=>now(now(k34)(later(()=>now(now(now(k10)(k8))(x41))(""))))(later(()=>now(now(k11)(x41))(""))))))))))(later(()=>now(k42)(x41))))))(later(()=>now(k42)(x42))))))(k1))))(later(()=>({c:1,f:[later(()=>({c:0,f:[k43,later(()=>now(now(now(now(now(now(k20)(k8))(k8))(k8))(later(()=>now(now(k22)(k8))(k44))))("Edit card: "))(x40)),later(()=>({c:1,f:[later(()=>({c:0,f:["ID",x39]})),later(()=>({c:1,f:[later(()=>({c:0,f:["Title",x41]})),later(()=>({c:1,f:[later(()=>({c:0,f:["Notes",x42]})),later(()=>({c:0,f:[]}))]}))]}))]})),later(()=>({c:1,f:["Save"]})),"en"]}))]}))))(later(()=>({c:0,f:[]})))))(x45=>({c:0,f:[]}))))(x46=>x47=>now(now(now(now(k52)(x48=>now(k37)(k38)))(later(()=>now(now(k18)(x21))(x46))))(x49=>now(now(now(now(now(k9)(later(()=>now(k37)(k38))))(later(()=>now(now(now(k10)(k12))(later(()=>now(now(k41)(later(()=>now(now(now(now(k46)(k8))(later(()=>now(now(k47)(k8))(later(()=>now(now(k48)(k8))(later(()=>now(now(k49)(k8))(k50))))))))(later(()=>now(k28)(x49))))(x47))))(later(()=>now(now(now(now(k46)(k8))(later(()=>now(now(k47)(k8))(later(()=>now(now(k48)(k8))(later(()=>now(now(k49)(k8))(k50))))))))(later(()=>now(k30)(x49))))(x22))))))(k1))))(later(()=>now(now(k15)(later(()=>now(now(k41)(later(()=>now(now(now(now(k46)(k8))(later(()=>now(now(k47)(k8))(later(()=>now(now(k48)(k8))(later(()=>now(now(k49)(k8))(k50))))))))(later(()=>now(k28)(x49))))(x47))))(later(()=>now(now(now(now(k46)(k8))(later(()=>now(now(k47)(k8))(later(()=>now(now(k48)(k8))(later(()=>now(now(k49)(k8))(k50))))))))(later(()=>now(k30)(x49))))(x22))))))(k1))))(later(()=>({c:1,f:[later(()=>({c:0,f:[k51,later(()=>now(now(now(now(now(now(k20)(k8))(k8))(k8))(later(()=>now(now(k22)(k8))(k44))))("Remove "))(x47)),later(()=>({c:1,f:[later(()=>({c:0,f:["ID",x46]})),later(()=>({c:0,f:[]}))]})),later(()=>({c:0,f:[]})),"en"]}))]}))))(later(()=>({c:0,f:[]})))))(x50=>({c:0,f:[]})))); // Board.means
const k6=later(()=>x51=>x52=>x53=>x54=>x55=>x56=>now(now(now(now(now(now(k53)(x57=>now(x51)(x57)))(x52))(x58=>x59=>now(now(x53)(x58))(x59)))(x60=>x61=>x62=>now(now(now(x54)(x60))(x61))(x62)))(x63=>x64=>x65=>x66=>now(now(now(now(x55)(x63))(x64))(x65))(x66)))(x67=>x68=>now(now(x56)(x67))(x68))); // Board.means.match_8
const k7=later(()=>null); // Except
const k8=later(()=>null); // String
const k9=later(()=>x69=>x70=>x71=>x72=>x73=>now(now(now(now(now(k54)(x69))(x70))(x71))(x74=>now(x72)))(x75=>now(x73))); // ite
const k10=later(()=>null); // Eq
const k11=later(()=>now(k55)); // instDecidableEqString
const k12=later(()=>null); // Bool
const k13=later(()=>x76=>now(now(now(now(k56)(x77=>now(k12)))(k1))(k2))(x76)); // Bool.not
const k14=later(()=>x78=>now(now(now(k57)(k58))(k59))(x79=>now(now(k36)(later(()=>now(now(now(k10)(k8))(later(()=>now(k60)(x79))))(x78))))(later(()=>now(now(k11)(later(()=>now(k60)(x79))))(x78))))); // Board.isLane
const k15=later(()=>now(k61)); // instDecidableEqBool
const k16=later(()=>x80=>x81=>now(now(now(now(now(k62)(x80))(x82=>now(k12)))(x81))(x83=>now(k1)))(x84=>now(k2))); // Option.isSome
const k17=later(()=>null); // Board.Task
const k18=later(()=>x85=>x86=>now(now(now(k63)(k17))(x87=>now(now(k36)(later(()=>now(now(now(k10)(k8))(later(()=>now(k27)(x87))))(x86))))(later(()=>now(now(k11)(later(()=>now(k27)(x87))))(x86)))))(later(()=>now(k24)(x85)))); // Board.State.find
const k19=later(()=>x88=>field(x88,2)); // Ui.Tx.id
const k20=later(()=>x89=>x90=>x91=>x92=>field(x92,0)); // HAppend.hAppend
const k21=later(()=>null); // List
const k22=later(()=>x93=>x94=>({c:0,f:[x95=>x96=>now(now(now(now(k64)(x93))(x94))(x95))(x96)]})); // instHAppendOfAppend
const k23=later(()=>x97=>({c:0,f:[later(()=>now(k65)(x97))]})); // List.instAppend
const k24=later(()=>x98=>field(x98,0)); // Board.State.tasks
const k25=later(()=>x99=>field(x99,1)); // Ui.Tx.who
const k26=later(()=>x100=>x101=>x102=>x103=>now(now(now(now(k32)(x104=>now(now(k7)(k8))(k3)))(later(()=>now(now(k18)(x100))(x101))))(x105=>({c:0,f:["There is no such card"]})))(x106=>now(now(now(now(now(k9)(later(()=>now(now(k7)(k8))(k3))))(later(()=>now(now(now(k33)(k8))(later(()=>now(k28)(x106))))(x102))))(later(()=>now(now(k34)(later(()=>now(now(now(k10)(k8))(later(()=>now(k28)(x106))))(x102))))(later(()=>now(now(k11)(later(()=>now(k28)(x106))))(x102))))))(later(()=>({c:0,f:["This card was changed before your edit arrived"]}))))(later(()=>({c:1,f:[later(()=>({c:0,f:[later(()=>now(now(now(now(k66)(k17))(k17))(x107=>now(now(now(now(now(k9)(k17))(later(()=>now(now(now(k10)(k8))(later(()=>now(k27)(x107))))(x101))))(later(()=>now(now(k11)(later(()=>now(k27)(x107))))(x101))))(later(()=>now(x103)(x107))))(x107)))(later(()=>now(k24)(x100))))]}))]}))))); // Board.change
const k27=later(()=>x108=>field(x108,0)); // Board.Task.key
const k28=later(()=>x109=>field(x109,1)); // Board.Task.title
const k29=later(()=>x110=>field(x110,2)); // Board.Task.notes
const k30=later(()=>x111=>field(x111,4)); // Board.Task.by_
const k31=later(()=>x112=>field(x112,3)); // Board.Task.lane
const k32=later(()=>x113=>x114=>x115=>x116=>now(now(now(now(now(k67)(k17))(x117=>now(x113)(x117)))(x114))(later(()=>now(x115)(k68))))(x118=>now(x116)(x118))); // Board.change.match_1
const k33=later(()=>x119=>x120=>x121=>now(k69)(later(()=>now(now(now(k10)(x119))(x120))(x121)))); // Ne
const k34=later(()=>x122=>x123=>({c:0,f:[later(()=>now(k13)(later(()=>now(now(k36)(x122))(x123)))),later(()=>now(now(k70)(x122))(x123))]})); // instDecidableNot
const k35=later(()=>_=>p=>l=>now(list(items(l).filter(x=>now(now(p)(x)).c===1)))); // List.filter
const k36=later(()=>x124=>x125=>field(x125,0)); // Decidable.decide
const k37=later(()=>null); // Option
const k38=later(()=>null); // Ui.Sentence
const k39=later(()=>x126=>x127=>x128=>x129=>now(now(now(now(now(k67)(k8))(x130=>now(x126)(x130)))(x127))(later(()=>now(x129)(k68))))(x131=>now(x128)(x131))); // Board.means.match_1
const k40=later(()=>x132=>now(now(now(now(k71)(k58))(k8))(x133=>now(k72)(x133)))(later(()=>now(now(now(k63)(k58))(x134=>now(now(k36)(later(()=>now(now(now(k10)(k8))(later(()=>now(k60)(x134))))(x132))))(later(()=>now(now(k11)(later(()=>now(k60)(x134))))(x132)))))(k59)))); // Board.laneLabel
const k41=later(()=>x135=>x136=>now(now(now(now(k56)(x137=>now(k12)))(k2))(x136))(x135)); // Bool.and
const k42=later(()=>x138=>now(now(now(k73)(k74))(later(()=>now(k75)(x138))))(k76)); // Ui.safeText
const k43=later(()=>({c:2,f:[]})); // Ui.PlaceKind.form
const k44=later(()=>({c:0,f:[x139=>x140=>now(now(k77)(x139))(x140)]})); // instAppendString
const k45=later(()=>x141=>x142=>x143=>x144=>x145=>now(now(now(now(now(k78)(k17))(x146=>now(now(x141)(x146))(x143)))(x142))(x147=>now(now(now(now(now(k78)(k8))(x148=>now(now(x141)(later(()=>({c:1,f:[x147]}))))(x148)))(x143))(x149=>now(now(x144)(x147))(x149)))(x150=>now(now(x145)(later(()=>({c:1,f:[x147]}))))(x143))))(x151=>now(now(x145)(x142))(x143))); // Board.means.match_3
const k46=later(()=>x152=>x153=>field(x153,0)); // BEq.beq
const k47=later(()=>x154=>x155=>field(x155,2)); // Std.PreorderPackage.toBEq
const k48=later(()=>x156=>x157=>field(x157,0)); // Std.LinearPreorderPackage.toPreorderPackage
const k49=later(()=>x158=>x159=>field(x159,0)); // Std.LinearOrderPackage.toLinearPreorderPackage
const k50=later(()=>now(now(k79)(k8))(later(()=>({c:0,f:[later(()=>({c:0,f:[later(()=>({c:0,f:[later(()=>now(now(k80)(later(()=>now(k81)(k8))))(k82)),later(()=>now(now(k80)(later(()=>now(now(k83)(k8))(later(()=>now(now(k80)(later(()=>now(k81)(k8))))(k82))))))(k84)),later(()=>(x160=>now(now(k80)(later(()=>now(k85)(k8))))(k86))(later(()=>now(now(k80)(later(()=>now(k81)(k8))))(k82)))),later(()=>(x161=>(x162=>now(now(k80)(later(()=>now(k87)(k8))))(later(()=>now(now(k88)(k8))(k11))))(later(()=>now(now(k80)(later(()=>now(now(k83)(k8))(later(()=>now(now(k80)(later(()=>now(k81)(k8))))(k82))))))(k84))))(later(()=>now(now(k80)(later(()=>now(k81)(k8))))(k82)))),k89,later(()=>(x163=>(x164=>(x165=>(x166=>now(now(k80)(later(()=>now(now(k90)(k8))(x165))))(k91))(k89))(later(()=>now(now(k80)(later(()=>now(k85)(k8))))(k86))))(later(()=>now(now(k80)(later(()=>now(now(k83)(k8))(later(()=>now(now(k80)(later(()=>now(k81)(k8))))(k82))))))(k84))))(later(()=>now(now(k80)(later(()=>now(k81)(k8))))(k82)))),k92,k93,k94]})),later(()=>(x167=>(x168=>now(now(k80)(later(()=>now(k95)(k8))))(k96))(later(()=>now(now(k80)(later(()=>now(now(k83)(k8))(later(()=>now(now(k80)(later(()=>now(k81)(k8))))(k82))))))(k84))))(later(()=>now(now(k80)(later(()=>now(k81)(k8))))(k82)))),k97,k98,k99]})),k100,later(()=>(x169=>(x170=>now(now(now(k101)(k8))(x169))(x170))(later(()=>now(now(k80)(later(()=>now(now(k83)(k8))(later(()=>now(now(k80)(later(()=>now(k81)(k8))))(k82))))))(k84))))(later(()=>now(now(k80)(later(()=>now(k81)(k8))))(k82)))),later(()=>(x171=>(x172=>now(now(now(k102)(k8))(x171))(x172))(later(()=>now(now(k80)(later(()=>now(now(k83)(k8))(later(()=>now(now(k80)(later(()=>now(k81)(k8))))(k82))))))(k84))))(later(()=>now(now(k80)(later(()=>now(k81)(k8))))(k82)))),k103,k104]})))); // String.instLinearOrderPackage
const k51=later(()=>({c:0,f:[]})); // Ui.PlaceKind.action
const k52=later(()=>x173=>x174=>x175=>x176=>now(now(now(now(now(k67)(k17))(x177=>now(x173)(x177)))(x174))(later(()=>now(x176)(k68))))(x178=>now(x175)(x178))); // Board.means.match_6
const k53=later(()=>x179=>x180=>x181=>x182=>x183=>x184=>now(now(now(now(now(now(k105)(x179))(x185=>x186=>now(now(x181)(x185))(x186)))(x187=>x188=>x189=>now(now(now(x182)(x187))(x188))(x189)))(x190=>x191=>x192=>x193=>now(now(now(now(x183)(x190))(x191))(x192))(x193)))(x194=>x195=>now(now(x184)(x194))(x195)))(x180)); // Board.Command.casesOn
const k54=later(()=>x196=>x197=>x198=>x199=>x200=>now(now(now(now(now(k106)(x201=>null))(later(()=>now(now(k36)(x197))(x198))))(x200))(x199))(later(()=>now(now(k107)(x197))(x198)))); // dite
const k55=later(()=>a=>b=>decided(now(a)===now(b))); // String.decEq
const k56=later(()=>x202=>x203=>x204=>x205=>{const m=open(now(x205));switch(m.c){case 0:return now([x202,x203,x204].reduce((f,x)=>now(f)(x),r206));case 1:return now([x202,x203,x204].reduce((f,x)=>now(f)(x),r210));}return none();}); // Bool.rec
const k57=later(()=>_=>l=>p=>{for(l=now(l);l.c===1;l=now(l.f[1]))if(now(now(p)(l.f[0])).c===1)return bool(true);return bool(false);}); // List.any
const k58=later(()=>null); // Board.Lane
const k59=later(()=>({c:1,f:[later(()=>({c:0,f:["todo","To do"]})),later(()=>({c:1,f:[later(()=>({c:0,f:["doing","Doing"]})),later(()=>({c:1,f:[later(()=>({c:0,f:["review","Review"]})),later(()=>({c:1,f:[later(()=>({c:0,f:["done","Done"]})),later(()=>({c:0,f:[]}))]}))]}))]}))]})); // Board.lanes
const k60=later(()=>x214=>field(x214,0)); // Board.Lane.key
const k61=later(()=>x215=>x216=>({c:0,f:[later(()=>now(now(k108)(x215))(x216)),later(()=>now(now(k109)(x215))(x216))]})); // Bool.decEq
const k62=later(()=>x217=>x218=>x219=>x220=>x221=>now(now(now(now(now(k67)(x217))(x222=>now(x218)(x222)))(x219))(later(()=>now(x221)(k68))))(x223=>now(x220)(x223))); // Option.isSome.match_1
const k63=later(()=>_=>p=>l=>{for(l=now(l);l.c===1;l=now(l.f[1]))if(now(now(p)(l.f[0])).c===1)return {c:1,f:[l.f[0]]};return {c:0,f:[]};}); // List.find?
const k64=later(()=>x224=>x225=>field(x225,0)); // Append.append
const k65=later(()=>_=>a=>b=>now(items(a).reduceRight((r,x)=>({c:1,f:[x,r]}),b))); // List.append
const k66=later(()=>_=>_=>f=>l=>now(list(items(l).map(x=>later(()=>now(f)(x)))))); // List.map
const k67=later(()=>x226=>x227=>x228=>x229=>x230=>now(now(now(now(now(k110)(x226))(x227))(x229))(x231=>now(x230)(x231)))(x228)); // Option.casesOn
const k68=later(()=>now(k111)); // Unit.unit
const k69=later(()=>x232=>null); // Not
const k70=later(()=>null); // instDecidableNot._proof_1
const k71=later(()=>x233=>x234=>x235=>x236=>now(now(now(now(now(k112)(x233))(x237=>now(k37)(x234)))(x236))(x238=>({c:1,f:[later(()=>now(x235)(x238))]})))(x239=>({c:0,f:[]}))); // Option.map
const k72=later(()=>x240=>field(x240,1)); // Board.Lane.label
const k73=later(()=>_=>l=>p=>{for(l=now(l);l.c===1;l=now(l.f[1]))if(now(now(p)(l.f[0])).c===0)return bool(false);return bool(true);}); // List.all
const k74=later(()=>null); // Char
const k75=later(()=>s=>now(listOf(now(s)))); // String.toList
const k76=later(()=>x241=>(x242=>now(now(k41)(later(()=>now(now(k41)(later(()=>now(now(k41)(later(()=>now(now(k41)(later(()=>now(now(k41)(later(()=>now(now(k41)(later(()=>now(now(k41)(later(()=>now(now(k41)(later(()=>now(now(k36)(later(()=>now(now(now(now(k113)(k114))(k115))(x242))(later(()=>now(now(now(k116)(k114))(32n))(later(()=>now(k117)(32n))))))))(later(()=>now(now(k118)(later(()=>now(now(now(k116)(k114))(32n))(later(()=>now(k117)(32n))))))(x242))))))(later(()=>now(now(k36)(later(()=>now(now(now(k33)(k114))(x242))(later(()=>now(now(now(k116)(k114))(127n))(later(()=>now(k117)(127n))))))))(later(()=>now(now(k34)(later(()=>now(now(now(k10)(k114))(x242))(later(()=>now(now(now(k116)(k114))(127n))(later(()=>now(k117)(127n))))))))(later(()=>now(now(k119)(x242))(later(()=>now(now(now(k116)(k114))(127n))(later(()=>now(k117)(127n))))))))))))))(later(()=>now(k13)(later(()=>now(now(k41)(later(()=>now(now(k36)(later(()=>now(now(now(now(k120)(k114))(k115))(later(()=>now(now(now(k116)(k114))(128n))(later(()=>now(k117)(128n))))))(x242))))(later(()=>now(now(k118)(later(()=>now(now(now(k116)(k114))(128n))(later(()=>now(k117)(128n))))))(x242))))))(later(()=>now(now(k36)(later(()=>now(now(now(now(k120)(k114))(k115))(x242))(later(()=>now(now(now(k116)(k114))(159n))(later(()=>now(k117)(159n))))))))(later(()=>now(now(k118)(x242))(later(()=>now(now(now(k116)(k114))(159n))(later(()=>now(k117)(159n))))))))))))))))(later(()=>now(k13)(later(()=>now(now(k41)(later(()=>now(now(k36)(later(()=>now(now(now(now(k120)(k114))(k115))(later(()=>now(now(now(k116)(k114))(8203n))(later(()=>now(k117)(8203n))))))(x242))))(later(()=>now(now(k118)(later(()=>now(now(now(k116)(k114))(8203n))(later(()=>now(k117)(8203n))))))(x242))))))(later(()=>now(now(k36)(later(()=>now(now(now(now(k120)(k114))(k115))(x242))(later(()=>now(now(now(k116)(k114))(8207n))(later(()=>now(k117)(8207n))))))))(later(()=>now(now(k118)(x242))(later(()=>now(now(now(k116)(k114))(8207n))(later(()=>now(k117)(8207n))))))))))))))))(later(()=>now(k13)(later(()=>now(now(k41)(later(()=>now(now(k36)(later(()=>now(now(now(now(k120)(k114))(k115))(later(()=>now(now(now(k116)(k114))(8234n))(later(()=>now(k117)(8234n))))))(x242))))(later(()=>now(now(k118)(later(()=>now(now(now(k116)(k114))(8234n))(later(()=>now(k117)(8234n))))))(x242))))))(later(()=>now(now(k36)(later(()=>now(now(now(now(k120)(k114))(k115))(x242))(later(()=>now(now(now(k116)(k114))(8238n))(later(()=>now(k117)(8238n))))))))(later(()=>now(now(k118)(x242))(later(()=>now(now(now(k116)(k114))(8238n))(later(()=>now(k117)(8238n))))))))))))))))(later(()=>now(k13)(later(()=>now(now(k41)(later(()=>now(now(k36)(later(()=>now(now(now(now(k120)(k114))(k115))(later(()=>now(now(now(k116)(k114))(8294n))(later(()=>now(k117)(8294n))))))(x242))))(later(()=>now(now(k118)(later(()=>now(now(now(k116)(k114))(8294n))(later(()=>now(k117)(8294n))))))(x242))))))(later(()=>now(now(k36)(later(()=>now(now(now(now(k120)(k114))(k115))(x242))(later(()=>now(now(now(k116)(k114))(8297n))(later(()=>now(k117)(8297n))))))))(later(()=>now(now(k118)(x242))(later(()=>now(now(now(k116)(k114))(8297n))(later(()=>now(k117)(8297n))))))))))))))))(later(()=>now(now(k36)(later(()=>now(now(now(k33)(k114))(x242))(later(()=>now(now(now(k116)(k114))(65279n))(later(()=>now(k117)(65279n))))))))(later(()=>now(now(k34)(later(()=>now(now(now(k10)(k114))(x242))(later(()=>now(now(now(k116)(k114))(65279n))(later(()=>now(k117)(65279n))))))))(later(()=>now(now(k119)(x242))(later(()=>now(now(now(k116)(k114))(65279n))(later(()=>now(k117)(65279n))))))))))))))(later(()=>now(now(k36)(later(()=>now(now(now(k33)(k114))(x242))(later(()=>now(now(now(k116)(k114))(8220n))(later(()=>now(k117)(8220n))))))))(later(()=>now(now(k34)(later(()=>now(now(now(k10)(k114))(x242))(later(()=>now(now(now(k116)(k114))(8220n))(later(()=>now(k117)(8220n))))))))(later(()=>now(now(k119)(x242))(later(()=>now(now(now(k116)(k114))(8220n))(later(()=>now(k117)(8220n))))))))))))))(later(()=>now(now(k36)(later(()=>now(now(now(k33)(k114))(x242))(later(()=>now(now(now(k116)(k114))(8221n))(later(()=>now(k117)(8221n))))))))(later(()=>now(now(k34)(later(()=>now(now(now(k10)(k114))(x242))(later(()=>now(now(now(k116)(k114))(8221n))(later(()=>now(k117)(8221n))))))))(later(()=>now(now(k119)(x242))(later(()=>now(now(now(k116)(k114))(8221n))(later(()=>now(k117)(8221n))))))))))))(later(()=>now(k121)(x241)))); // Ui.safeChar
const k77=later(()=>a=>b=>now(a)+now(b)); // String.append
const k78=later(()=>x243=>x244=>x245=>x246=>now(now(now(now(now(k110)(x243))(x247=>null))(x248=>now(x248)(later(()=>now(now(now(k122)(later(()=>now(now(k123)(later(()=>now(now(now(k116)(k114))(1n))(later(()=>now(k117)(1n))))))(later(()=>now(now(k124)(2n))(0n))))))(later(()=>now(now(now(k116)(k114))(1n))(later(()=>now(k117)(1n))))))(later(()=>({c:0,f:[]})))))))(x249=>x250=>now(x246)(x249)))(x245)); // Board.means._sparseCasesOn_3
const k79=later(()=>x251=>x252=>(x253=>(x254=>(x255=>(x256=>(x257=>({c:0,f:[x253,later(()=>now(now(k125)(x251))(x252)),x254,x255,x256,x257]}))(later(()=>now(now(k126)(x251))(x252))))(later(()=>now(now(k127)(x251))(x252))))(later(()=>now(now(k128)(x251))(x252))))(later(()=>now(now(k129)(x251))(x252))))(later(()=>now(now(k130)(x251))(later(()=>now(now(k131)(x251))(x252)))))); // Std.LinearOrderPackage.ofLE
const k80=later(()=>x258=>x259=>now(x259)); // inferInstance
const k81=later(()=>null); // LE
const k82=later(()=>({c:0,f:[k132]})); // String.instLE
const k83=later(()=>x260=>x261=>now(now(now(k133)(x260))(x260))(later(()=>now(now(k120)(x260))(x261)))); // DecidableLE
const k84=later(()=>x262=>x263=>({c:0,f:[later(()=>now(k13)(later(()=>now(now(k36)(later(()=>now(now(now(now(k134)(k8))(k86))(x263))(x262))))(later(()=>now(now(k91)(x263))(x262)))))),later(()=>now(now(k135)(x262))(x263))]})); // String.decLE
const k85=later(()=>null); // LT
const k86=later(()=>({c:0,f:[x264=>x265=>now(now(now(now(k134)(k136))(k137))(later(()=>now(k138)(x264))))(later(()=>now(k138)(x265)))]})); // String.instLT
const k87=later(()=>null); // BEq
const k88=later(()=>x266=>x267=>({c:0,f:[x268=>x269=>now(now(k36)(later(()=>now(now(now(k10)(x266))(x268))(x269))))(later(()=>now(now(x267)(x268))(x269)))]})); // instBEqOfDecidableEq
const k89=later(()=>null); // String.instLinearOrderPackage._proof_1
const k90=later(()=>x270=>x271=>now(now(now(k133)(x270))(x270))(later(()=>now(now(k134)(x270))(x271)))); // DecidableLT
const k91=later(()=>x272=>x273=>now(now(k139)(later(()=>now(k138)(x272))))(later(()=>now(k138)(x273)))); // String.decidableLT
const k92=later(()=>null); // String.instLinearOrderPackage._proof_2
const k93=later(()=>null); // String.instLinearOrderPackage._proof_10
const k94=later(()=>null); // String.instLinearOrderPackage._proof_3
const k95=later(()=>null); // Ord
const k96=later(()=>({c:0,f:[k140]})); // String.instOrd
const k97=later(()=>null); // String.instLinearOrderPackage._proof_4
const k98=later(()=>null); // String.instLinearOrderPackage._proof_5
const k99=later(()=>null); // String.instLinearOrderPackage._proof_6
const k100=later(()=>null); // String.instLinearOrderPackage._proof_7
const k101=later(()=>x274=>x275=>x276=>({c:0,f:[x277=>x278=>now(now(now(now(now(k9)(x274))(later(()=>now(now(now(now(k120)(x274))(x275))(x277))(x278))))(later(()=>now(now(x276)(x277))(x278))))(x277))(x278)]})); // Min.leftLeaningOfLE
const k102=later(()=>x279=>x280=>x281=>({c:0,f:[x282=>x283=>now(now(now(now(now(k9)(x279))(later(()=>now(now(now(now(k120)(x279))(x280))(x283))(x282))))(later(()=>now(now(x281)(x283))(x282))))(x282))(x283)]})); // Max.leftLeaningOfLE
const k103=later(()=>null); // String.instLinearOrderPackage._proof_8
const k104=later(()=>null); // String.instLinearOrderPackage._proof_9
const k105=later(()=>x284=>x285=>x286=>x287=>x288=>x289=>{const m=open(now(x289));switch(m.c){case 0:return now([x284,x285,x286,x287,x288,m.f[0],m.f[1]].reduce((f,x)=>now(f)(x),r290));case 1:return now([x284,x285,x286,x287,x288,m.f[0],m.f[1],m.f[2]].reduce((f,x)=>now(f)(x),r298));case 2:return now([x284,x285,x286,x287,x288,m.f[0],m.f[1],m.f[2],m.f[3]].reduce((f,x)=>now(f)(x),r307));case 3:return now([x284,x285,x286,x287,x288,m.f[0],m.f[1]].reduce((f,x)=>now(f)(x),r317));}return none();}); // Board.Command.rec
const k106=later(()=>x325=>x326=>x327=>x328=>now(now(now(now(k56)(x325))(x327))(x328))(x326)); // Bool.casesOn
const k107=later(()=>null); // Decidable.reflects_decide
const k108=later(()=>x329=>x330=>now(now(now(now(k141)(x331=>now(k12)))(x330))(x332=>now(k13)(x329)))(x333=>now(x329))); // Bool.beq
const k109=later(()=>null); // Bool.decEq._proof_1
const k110=later(()=>x334=>x335=>x336=>x337=>x338=>{const m=open(now(x338));switch(m.c){case 0:return now([x334,x335,x336,x337].reduce((f,x)=>now(f)(x),r339));case 1:return now([x334,x335,x336,x337,m.f[0]].reduce((f,x)=>now(f)(x),r344));}return none();}); // Option.rec
const k111=later(()=>({c:0,f:[]})); // PUnit.unit
const k112=later(()=>x350=>x351=>x352=>x353=>x354=>now(now(now(now(now(k67)(x350))(x355=>now(x351)(x355)))(x352))(later(()=>now(x354)(k68))))(x356=>now(x353)(x356))); // Option.getD.match_1
const k113=later(()=>x357=>x358=>x359=>x360=>now(now(now(now(k120)(x357))(x358))(x360))(x359)); // GE.ge
const k114=later(()=>null); // Nat
const k115=later(()=>({c:0,f:[k142]})); // instLENat
const k116=later(()=>x361=>x362=>x363=>field(x363,0)); // OfNat.ofNat
const k117=later(()=>x364=>({c:0,f:[x364]})); // instOfNatNat
const k118=later(()=>a=>b=>((a,b)=>decided(a<=b))(now(a),now(b))); // Nat.decLe
const k119=later(()=>now(k143)); // instDecidableEqNat
const k120=later(()=>x365=>x366=>field(x366,0)); // LE.le
const k121=later(()=>x367=>now(k144)(later(()=>now(k145)(x367)))); // Char.toNat
const k122=later(()=>null); // Nat.ne_of_beq_eq_false
const k123=later(()=>a=>b=>((a,b)=>a&b)(now(a),now(b))); // Nat.land
const k124=later(()=>a=>b=>((a,b)=>a>>b)(now(a),now(b))); // Nat.shiftRight
const k125=later(()=>null); // Std.LinearOrderPackage.ofLE._proof_3
const k126=later(()=>null); // Std.LinearOrderPackage.ofLE._proof_2
const k127=later(()=>null); // Std.LinearOrderPackage.ofLE._proof_1
const k128=later(()=>x368=>x369=>field(x369,3)); // Std.Packages.LinearOrderOfLEArgs.max
const k129=later(()=>x370=>x371=>field(x371,2)); // Std.Packages.LinearOrderOfLEArgs.min
const k130=later(()=>x372=>x373=>(x374=>(x375=>({c:0,f:[x374,x375,later(()=>now(now(k146)(x372))(x373)),later(()=>now(now(k147)(x372))(x373))]}))(later(()=>now(now(k148)(x372))(x373))))(later(()=>now(now(k149)(x372))(later(()=>now(now(k150)(x372))(x373)))))); // Std.LinearPreorderPackage.ofLE
const k131=later(()=>x376=>x377=>field(x377,0)); // Std.Packages.LinearOrderOfLEArgs.toLinearPreorderOfLEArgs
const k132=later(()=>x378=>x379=>now(k69)(later(()=>now(now(now(now(k134)(k8))(k86))(x379))(x378)))); // String.le
const k133=later(()=>x380=>x381=>x382=>null); // DecidableRel
const k134=later(()=>x383=>x384=>field(x384,0)); // LT.lt
const k135=later(()=>null); // String.decLE._proof_1
const k136=later(()=>null); // ByteArray
const k137=later(()=>({c:0,f:[x385=>x386=>now(now(now(now(k134)(later(()=>now(k151)(k152))))(later(()=>now(now(k153)(k152))(k154))))(later(()=>now(k155)(x385))))(later(()=>now(k155)(x386)))]})); // ByteArray.instLT
const k138=later(()=>x387=>field(x387,0)); // String.toByteArray
const k139=later(()=>now(k156)); // ByteArray.instDecidableLT
const k140=later(()=>x388=>x389=>now(now(now(now(k157)(k136))(k158))(later(()=>now(k138)(x388))))(later(()=>now(k138)(x389)))); // String.compare
const k141=later(()=>x390=>x391=>x392=>x393=>now(now(now(now(k106)(x394=>now(x390)(x394)))(x391))(later(()=>now(x392)(k68))))(later(()=>now(x393)(k68)))); // Bool.Internal.and.match_1
const k142=later(()=>null); // Nat.le
const k143=later(()=>a=>b=>((a,b)=>decided(a===b))(now(a),now(b))); // Nat.decEq
const k144=later(()=>x395=>now(now(k159)(later(()=>now(now(now(k116)(k114))(32n))(later(()=>now(k117)(32n))))))(later(()=>now(k160)(x395)))); // UInt32.toNat
const k145=later(()=>x396=>field(x396,0)); // Char.val
const k146=later(()=>null); // Std.LinearPreorderPackage.ofLE._proof_1
const k147=later(()=>null); // Std.Packages.LinearPreorderOfLEArgs.le_total
const k148=later(()=>x397=>x398=>field(x398,1)); // Std.Packages.LinearPreorderOfLEArgs.ord
const k149=later(()=>x399=>x400=>(x401=>(x402=>(x403=>(x404=>(x405=>({c:0,f:[x401,x402,x403,x404,x405,later(()=>now(now(k161)(x399))(x400)),later(()=>now(now(k162)(x399))(x400)),later(()=>now(now(k163)(x399))(x400))]}))(later(()=>now(now(k164)(x399))(x400))))(later(()=>now(now(k165)(x399))(x400))))(later(()=>now(now(k166)(x399))(x400))))(later(()=>now(now(k167)(x399))(x400))))(later(()=>now(now(k168)(x399))(x400)))); // Std.PreorderPackage.ofLE
const k150=later(()=>x406=>x407=>field(x407,0)); // Std.Packages.LinearPreorderOfLEArgs.toPreorderOfLEArgs
const k151=later(()=>null); // Array
const k152=later(()=>null); // UInt8
const k153=later(()=>x408=>x409=>({c:0,f:[x410=>x411=>now(now(now(now(k134)(later(()=>now(k21)(x408))))(later(()=>now(now(k169)(x408))(x409))))(later(()=>now(now(k170)(x408))(x410))))(later(()=>now(now(k170)(x408))(x411)))]})); // Array.instLT
const k154=later(()=>({c:0,f:[k171]})); // instLTUInt8
const k155=later(()=>x412=>field(x412,0)); // ByteArray.data
const k156=later(()=>x413=>x414=>now(now(now(now(k172)(later(()=>now(now(now(now(k134)(k136))(k137))(x413))(x414))))(later(()=>now(now(now(now(k134)(later(()=>now(k151)(k152))))(later(()=>now(now(k153)(k152))(k154))))(later(()=>now(k155)(x413))))(later(()=>now(k155)(x414))))))(later(()=>now(now(k173)(x413))(x414))))(later(()=>now(now(now(now(now(now(k174)(k152))(k175))(k154))(k176))(later(()=>now(k155)(x413))))(later(()=>now(k155)(x414)))))); // ByteArray.decidableLT
const k157=later(()=>x415=>x416=>field(x416,0)); // Ord.compare
const k158=later(()=>({c:0,f:[k177]})); // ByteArray.instOrd
const k159=later(()=>x417=>x418=>now(now(k178)(later(()=>now(now(now(now(now(now(k179)(k114))(k114))(k114))(later(()=>now(now(now(k180)(k114))(k114))(later(()=>now(now(k181)(k114))(k182))))))(later(()=>now(now(now(k116)(k114))(2n))(later(()=>now(k117)(2n))))))(x417))))(later(()=>now(now(k183)(x417))(x418)))); // BitVec.toNat
const k160=later(()=>x419=>field(x419,0)); // UInt32.toBitVec
const k161=later(()=>null); // Std.PreorderPackage.ofLE._proof_3
const k162=later(()=>x420=>x421=>field(x421,1)); // Std.Packages.PreorderOfLEArgs.decidableLE
const k163=later(()=>x422=>x423=>field(x423,5)); // Std.Packages.PreorderOfLEArgs.decidableLT
const k164=later(()=>null); // Std.PreorderPackage.ofLE._proof_2
const k165=later(()=>null); // Std.PreorderPackage.ofLE._proof_1
const k166=later(()=>x424=>x425=>field(x425,3)); // Std.Packages.PreorderOfLEArgs.beq
const k167=later(()=>x426=>x427=>field(x427,2)); // Std.Packages.PreorderOfLEArgs.lt
const k168=later(()=>x428=>x429=>field(x429,0)); // Std.Packages.PreorderOfLEArgs.le
const k169=later(()=>x430=>x431=>({c:0,f:[later(()=>now(now(k184)(x430))(x431))]})); // List.instLT
const k170=later(()=>x432=>x433=>field(x433,0)); // Array.toList
const k171=later(()=>x434=>x435=>now(now(now(now(k134)(later(()=>now(k185)(later(()=>now(now(now(k116)(k114))(8n))(later(()=>now(k117)(8n))))))))(later(()=>now(k186)(later(()=>now(now(now(k116)(k114))(8n))(later(()=>now(k117)(8n))))))))(later(()=>now(k187)(x434))))(later(()=>now(k187)(x435)))); // UInt8.lt
const k172=later(()=>x436=>x437=>x438=>x439=>now(now(now(now(k188)(x437))(x436))(x439))(x438)); // decidable_of_iff
const k173=later(()=>null); // ByteArray.data_lt_data
const k174=later(()=>x440=>x441=>x442=>x443=>x444=>x445=>now(now(now(now(k172)(later(()=>now(now(now(now(k134)(later(()=>now(k151)(x440))))(later(()=>now(now(k153)(x440))(x442))))(x444))(x445))))(later(()=>now(now(now(k10)(k12))(later(()=>now(now(now(now(now(k189)(x440))(later(()=>now(now(k88)(x440))(x441))))(x444))(x445))(x446=>x447=>now(now(k36)(later(()=>now(now(now(now(k134)(x440))(x442))(x446))(x447))))(later(()=>now(now(x443)(x446))(x447)))))))(k1))))(later(()=>now(now(now(now(now(now(k190)(x440))(x441))(x442))(x443))(x444))(x445))))(later(()=>now(now(k15)(later(()=>now(now(now(now(now(k189)(x440))(later(()=>now(now(k88)(x440))(x441))))(x444))(x445))(x448=>x449=>now(now(k36)(later(()=>now(now(now(now(k134)(x440))(x442))(x448))(x449))))(later(()=>now(now(x443)(x448))(x449)))))))(k1)))); // Array.instDecidableLTOfDecidableEq
const k175=later(()=>now(k191)); // instDecidableEqUInt8
const k176=later(()=>x450=>x451=>({c:0,f:[later(()=>now(now(k192)(later(()=>now(k193)(later(()=>now(now(k159)(later(()=>now(now(now(k116)(k114))(8n))(later(()=>now(k117)(8n))))))(later(()=>now(k187)(x450))))))))(later(()=>now(now(k159)(later(()=>now(now(now(k116)(k114))(8n))(later(()=>now(k117)(8n))))))(later(()=>now(k187)(x451)))))),later(()=>now(now(k194)(x450))(x451))]})); // UInt8.decLt
const k177=later(()=>x452=>x453=>now(now(now(now(k157)(later(()=>now(k151)(k152))))(later(()=>now(now(k195)(k152))(k196))))(later(()=>now(k155)(x452))))(later(()=>now(k155)(x453)))); // ByteArray.compare
const k178=later(()=>x454=>x455=>field(x455,0)); // Fin.val
const k179=later(()=>x456=>x457=>x458=>x459=>field(x459,0)); // HPow.hPow
const k180=later(()=>x460=>x461=>x462=>({c:0,f:[x463=>x464=>now(now(now(now(now(k197)(x460))(x461))(x462))(x463))(x464)]})); // instHPow
const k181=later(()=>x465=>x466=>({c:0,f:[x467=>x468=>now(now(now(now(k198)(x465))(x466))(x467))(x468)]})); // instPowNat
const k182=later(()=>({c:0,f:[k199]})); // instNatPowNat
const k183=later(()=>x469=>x470=>field(x470,0)); // BitVec.toFin
const k184=later(()=>x471=>x472=>now(now(k200)(x471))(x473=>x474=>now(now(now(now(k134)(x471))(x472))(x473))(x474))); // List.lt
const k185=later(()=>null); // BitVec
const k186=later(()=>x475=>({c:0,f:[x476=>x477=>now(now(now(now(k134)(k114))(k201))(later(()=>now(now(k159)(x475))(x476))))(later(()=>now(now(k159)(x475))(x477)))]})); // instLTBitVec
const k187=later(()=>x478=>field(x478,0)); // UInt8.toBitVec
const k188=later(()=>x479=>x480=>x481=>x482=>({c:0,f:[later(()=>now(now(k36)(x479))(x481)),later(()=>now(now(now(now(k202)(x479))(x480))(x481))(x482))]})); // decidable_of_decidable_of_iff
const k189=later(()=>x483=>x484=>x485=>x486=>x487=>now(now(now(now(now(now(k203)(x483))(x484))(x485))(x486))(x487))(later(()=>now(now(now(k116)(k114))(0n))(later(()=>now(k117)(0n)))))); // Array.lex
const k190=later(()=>null); // Array.instDecidableLTOfDecidableEq._proof_1
const k191=later(()=>x488=>x489=>({c:0,f:[later(()=>now(now(k36)(later(()=>now(now(now(k10)(later(()=>now(k185)(later(()=>now(now(now(k116)(k114))(8n))(later(()=>now(k117)(8n))))))))(later(()=>now(k187)(x488))))(later(()=>now(k187)(x489))))))(later(()=>now(now(now(k204)(later(()=>now(now(now(k116)(k114))(8n))(later(()=>now(k117)(8n))))))(later(()=>now(k187)(x488))))(later(()=>now(k187)(x489)))))),later(()=>now(now(k205)(x488))(x489))]})); // UInt8.decEq
const k192=later(()=>a=>b=>((a,b)=>bool(a<=b))(now(a),now(b))); // Nat.ble
const k193=later(()=>n=>now(n)+1n); // Nat.succ
const k194=later(()=>null); // UInt8.decLt._proof_1
const k195=later(()=>x490=>x491=>({c:0,f:[later(()=>now(now(k206)(x490))(later(()=>now(now(k157)(x490))(x491))))]})); // Array.instOrd
const k196=later(()=>({c:0,f:[x492=>x493=>now(now(now(now(now(now(k207)(k152))(x492))(x493))(k154))(later(()=>now(now(k176)(x492))(x493))))(k175)]})); // UInt8.instOrd
const k197=later(()=>x494=>x495=>x496=>field(x496,0)); // Pow.pow
const k198=later(()=>x497=>x498=>field(x498,0)); // NatPow.pow
const k199=later(()=>a=>b=>((a,b)=>a**b)(now(a),now(b))); // Nat.pow
const k200=later(()=>null); // List.Lex
const k201=later(()=>({c:0,f:[k208]})); // instLTNat
const k202=later(()=>null); // decidable_of_decidable_of_iff._proof_1
const k203=later(()=>x499=>x500=>x501=>x502=>x503=>now(now(now(now(k209)(k114))(x504=>now(k12)))(x505=>now(now(now(now(now(now(k210)(k114))(k114))(k114))(later(()=>now(now(k211)(k114))(k212))))(later(()=>now(now(k213)(x499))(x501))))(x505)))(x506=>x507=>now(now(now(now(now(k54)(k12))(later(()=>now(now(now(now(k120)(k114))(k115))(later(()=>now(now(k213)(x499))(x501))))(x506))))(later(()=>now(now(k118)(later(()=>now(now(k213)(x499))(x501))))(x506))))(x508=>now(now(k36)(later(()=>now(now(now(now(k134)(k114))(k201))(x506))(later(()=>now(now(k213)(x499))(x502))))))(later(()=>now(now(k214)(x506))(later(()=>now(now(k213)(x499))(x502)))))))(x509=>now(now(now(now(now(k54)(k12))(later(()=>now(now(now(now(k120)(k114))(k115))(later(()=>now(now(k213)(x499))(x502))))(x506))))(later(()=>now(now(k118)(later(()=>now(now(k213)(x499))(x502))))(x506))))(x510=>now(k2)))(x511=>now(now(now(now(now(k54)(k12))(later(()=>now(now(now(k10)(k12))(later(()=>now(now(x503)(later(()=>now(now(now(now(now(now(now(now(k215)(later(()=>now(k151)(x499))))(k114))(x499))(x512=>x513=>now(now(now(now(k134)(k114))(k201))(x513))(later(()=>now(now(k213)(x499))(x512)))))(later(()=>now(k216)(x499))))(x501))(x506))(later(()=>now(now(now(now(now(k217)(x499))(x501))(x502))(x506))(x509))))))(later(()=>now(now(now(now(now(now(now(now(k215)(later(()=>now(k151)(x499))))(k114))(x499))(x514=>x515=>now(now(now(now(k134)(k114))(k201))(x515))(later(()=>now(now(k213)(x499))(x514)))))(later(()=>now(k216)(x499))))(x502))(x506))(later(()=>now(now(now(now(now(k218)(x499))(x501))(x502))(x506))(x511))))))))(k1))))(later(()=>now(now(k15)(later(()=>now(now(x503)(later(()=>now(now(now(now(now(now(now(now(k215)(later(()=>now(k151)(x499))))(k114))(x499))(x516=>x517=>now(now(now(now(k134)(k114))(k201))(x517))(later(()=>now(now(k213)(x499))(x516)))))(later(()=>now(k216)(x499))))(x501))(x506))(later(()=>now(now(now(now(now(k217)(x499))(x501))(x502))(x506))(x509))))))(later(()=>now(now(now(now(now(now(now(now(k215)(later(()=>now(k151)(x499))))(k114))(x499))(x518=>x519=>now(now(now(now(k134)(k114))(k201))(x519))(later(()=>now(now(k213)(x499))(x518)))))(later(()=>now(k216)(x499))))(x502))(x506))(later(()=>now(now(now(now(now(k218)(x499))(x501))(x502))(x506))(x511))))))))(k1))))(x520=>now(k1)))(x521=>now(now(now(now(now(k54)(k12))(later(()=>now(now(now(k10)(k12))(later(()=>now(now(now(now(k46)(x499))(x500))(later(()=>now(now(now(now(now(now(now(now(k215)(later(()=>now(k151)(x499))))(k114))(x499))(x522=>x523=>now(now(now(now(k134)(k114))(k201))(x523))(later(()=>now(now(k213)(x499))(x522)))))(later(()=>now(k216)(x499))))(x501))(x506))(later(()=>now(now(now(now(now(k217)(x499))(x501))(x502))(x506))(x509))))))(later(()=>now(now(now(now(now(now(now(now(k215)(later(()=>now(k151)(x499))))(k114))(x499))(x524=>x525=>now(now(now(now(k134)(k114))(k201))(x525))(later(()=>now(now(k213)(x499))(x524)))))(later(()=>now(k216)(x499))))(x502))(x506))(later(()=>now(now(now(now(now(k218)(x499))(x501))(x502))(x506))(x511))))))))(k1))))(later(()=>now(now(k15)(later(()=>now(now(now(now(k46)(x499))(x500))(later(()=>now(now(now(now(now(now(now(now(k215)(later(()=>now(k151)(x499))))(k114))(x499))(x526=>x527=>now(now(now(now(k134)(k114))(k201))(x527))(later(()=>now(now(k213)(x499))(x526)))))(later(()=>now(k216)(x499))))(x501))(x506))(later(()=>now(now(now(now(now(k217)(x499))(x501))(x502))(x506))(x509))))))(later(()=>now(now(now(now(now(now(now(now(k215)(later(()=>now(k151)(x499))))(k114))(x499))(x528=>x529=>now(now(now(now(k134)(k114))(k201))(x529))(later(()=>now(now(k213)(x499))(x528)))))(later(()=>now(k216)(x499))))(x502))(x506))(later(()=>now(now(now(now(now(k218)(x499))(x501))(x502))(x506))(x511))))))))(k1))))(x530=>now(now(x507)(later(()=>now(now(now(now(now(now(k219)(k114))(k114))(k114))(later(()=>now(now(k220)(k114))(k221))))(x506))(later(()=>now(now(now(k116)(k114))(1n))(later(()=>now(k117)(1n))))))))(later(()=>now(now(now(now(now(k222)(x499))(x501))(x502))(x506))(x509)))))(x531=>now(k2))))))); // Array.lex.go
const k204=later(()=>x532=>now(k223)(x532)); // instDecidableEqBitVec
const k205=later(()=>null); // UInt8.decEq._proof_1
const k206=later(()=>x533=>x534=>x535=>x536=>now(now(now(now(now(k224)(x533))(x534))(x535))(x536))(later(()=>now(now(now(k116)(k114))(0n))(later(()=>now(k117)(0n)))))); // Array.compareLex
const k207=later(()=>x537=>x538=>x539=>x540=>x541=>x542=>now(now(now(now(now(k9)(k225))(later(()=>now(now(now(now(k134)(x537))(x540))(x538))(x539))))(x541))(k226))(later(()=>now(now(now(now(now(k9)(k225))(later(()=>now(now(now(k10)(x537))(x538))(x539))))(later(()=>now(now(x542)(x538))(x539))))(k227))(k228)))); // compareOfLessAndEq
const k208=later(()=>x543=>x544=>now(now(k142)(later(()=>now(k193)(x543))))(x544)); // Nat.lt
const k209=later(()=>x545=>x546=>x547=>x548=>x549=>now(now(now(now(now(now(now(k229)(x545))(x546))(x547))(x548))(later(()=>now(k230)(later(()=>now(now(now(now(now(now(k219)(k114))(k114))(k114))(later(()=>now(now(k220)(k114))(k221))))(later(()=>now(x547)(x549))))(later(()=>now(now(now(k116)(k114))(1n))(later(()=>now(k117)(1n))))))))))(x549))(later(()=>now(now(now(k231)(x545))(x547))(x549)))); // WellFounded.Nat.fix
const k210=later(()=>x550=>x551=>x552=>x553=>field(x553,0)); // HSub.hSub
const k211=later(()=>x554=>x555=>({c:0,f:[x556=>x557=>now(now(now(now(k232)(x554))(x555))(x556))(x557)]})); // instHSub
const k212=later(()=>({c:0,f:[k233]})); // instSubNat
const k213=later(()=>x558=>x559=>now(now(k234)(x558))(later(()=>now(now(k170)(x558))(x559)))); // Array.size
const k214=later(()=>a=>b=>((a,b)=>decided(a<b))(now(a),now(b))); // Nat.decLt
const k215=later(()=>x560=>x561=>x562=>x563=>x564=>field(x564,0)); // GetElem.getElem
const k216=later(()=>x565=>({c:0,f:[x566=>x567=>x568=>now(now(now(now(k235)(x565))(x566))(x567))(x568)]})); // Array.instGetElemNatLtSize
const k217=later(()=>null); // Array.lex._proof_2
const k218=later(()=>null); // Array.lex._proof_4
const k219=later(()=>x569=>x570=>x571=>x572=>field(x572,0)); // HAdd.hAdd
const k220=later(()=>x573=>x574=>({c:0,f:[x575=>x576=>now(now(now(now(k236)(x573))(x574))(x575))(x576)]})); // instHAdd
const k221=later(()=>({c:0,f:[k237]})); // instAddNat
const k222=later(()=>null); // Array.lex.go._proof_1
const k223=later(()=>x577=>x578=>x579=>({c:0,f:[later(()=>now(now(k36)(later(()=>now(now(now(k10)(later(()=>now(k238)(later(()=>now(now(now(now(now(now(k179)(k114))(k114))(k114))(later(()=>now(now(now(k180)(k114))(k114))(later(()=>now(now(k181)(k114))(k182))))))(later(()=>now(now(now(k116)(k114))(2n))(later(()=>now(k117)(2n))))))(x577))))))(later(()=>now(now(k183)(x577))(x578))))(later(()=>now(now(k183)(x577))(x579))))))(later(()=>now(now(now(k239)(later(()=>now(now(now(now(now(now(k179)(k114))(k114))(k114))(later(()=>now(now(now(k180)(k114))(k114))(later(()=>now(now(k181)(k114))(k182))))))(later(()=>now(now(now(k116)(k114))(2n))(later(()=>now(k117)(2n))))))(x577))))(later(()=>now(now(k183)(x577))(x578))))(later(()=>now(now(k183)(x577))(x579)))))),later(()=>now(now(now(k240)(x577))(x578))(x579))]})); // BitVec.decEq
const k224=later(()=>x580=>x581=>x582=>x583=>now(now(now(now(k209)(k114))(x584=>now(k225)))(x585=>now(now(now(now(now(now(k210)(k114))(k114))(k114))(later(()=>now(now(k211)(k114))(k212))))(later(()=>now(now(k213)(x580))(x582))))(x585)))(x586=>x587=>now(now(now(now(now(k54)(k225))(later(()=>now(now(now(now(k120)(k114))(k115))(later(()=>now(now(k213)(x580))(x582))))(x586))))(later(()=>now(now(k118)(later(()=>now(now(k213)(x580))(x582))))(x586))))(x588=>now(now(now(now(now(k54)(k225))(later(()=>now(now(now(now(k120)(k114))(k115))(later(()=>now(now(k213)(x580))(x583))))(x586))))(later(()=>now(now(k118)(later(()=>now(now(k213)(x580))(x583))))(x586))))(x589=>now(k227)))(x590=>now(k226))))(x591=>now(now(now(now(now(k54)(k225))(later(()=>now(now(now(now(k120)(k114))(k115))(later(()=>now(now(k213)(x580))(x583))))(x586))))(later(()=>now(now(k118)(later(()=>now(now(k213)(x580))(x583))))(x586))))(x592=>now(k228)))(x593=>now(now(now(now(now(k241)(x594=>now(k225)))(later(()=>now(now(x581)(later(()=>now(now(now(now(now(now(now(now(k215)(later(()=>now(k151)(x580))))(k114))(x580))(x595=>x596=>now(now(now(now(k134)(k114))(k201))(x596))(later(()=>now(now(k213)(x580))(x595)))))(later(()=>now(k216)(x580))))(x582))(x586))(later(()=>now(now(now(now(now(k242)(x580))(x582))(x583))(x586))(x591))))))(later(()=>now(now(now(now(now(now(now(now(k215)(later(()=>now(k151)(x580))))(k114))(x580))(x597=>x598=>now(now(now(now(k134)(k114))(k201))(x598))(later(()=>now(now(k213)(x580))(x597)))))(later(()=>now(k216)(x580))))(x583))(x586))(later(()=>now(now(now(now(now(k243)(x580))(x582))(x583))(x586))(x593))))))))(x599=>now(k226)))(x600=>now(now(x587)(later(()=>now(now(now(now(now(now(k219)(k114))(k114))(k114))(later(()=>now(now(k220)(k114))(k221))))(x586))(later(()=>now(now(now(k116)(k114))(1n))(later(()=>now(k117)(1n))))))))(later(()=>now(now(now(now(now(k244)(x580))(x582))(x583))(x586))(x591)))))(x601=>now(k228)))))); // Array.compareLex.go
const k225=later(()=>null); // Ordering
const k226=later(()=>({c:0,f:[]})); // Ordering.lt
const k227=later(()=>({c:1,f:[]})); // Ordering.eq
const k228=later(()=>({c:2,f:[]})); // Ordering.gt
const k229=later(()=>x602=>x603=>x604=>x605=>x606=>now(now(now(now(k245)(x607=>null))(x608=>x609=>now(now(k246)(later(()=>now(x603)(x608))))(later(()=>now(now(now(now(k247)(x602))(x604))(x608))(x609)))))(x610=>x611=>x612=>x613=>now(now(x605)(x612))(x614=>x615=>now(now(x611)(x614))(later(()=>now(now(now(now(now(now(now(k248)(x602))(x604))(x610))(x612))(x613))(x614))(x615))))))(x606)); // WellFounded.Nat.fix.go
const k230=later(()=>x616=>now(now(now(now(now(k9)(k114))(later(()=>now(now(now(k10)(k12))(later(()=>now(now(k249)(x616))(x616))))(k1))))(later(()=>now(now(k15)(later(()=>now(now(k249)(x616))(x616))))(k1))))(x616))(x616)); // WellFounded.Nat.eager
const k231=later(()=>null); // WellFounded.Nat.fix._proof_2
const k232=later(()=>x617=>x618=>field(x618,0)); // Sub.sub
const k233=later(()=>a=>b=>((a,b)=>a<b?0n:a-b)(now(a),now(b))); // Nat.sub
const k234=later(()=>_=>l=>BigInt(items(l).length)); // List.length
const k235=later(()=>x619=>x620=>x621=>x622=>now(now(now(k250)(x619))(later(()=>now(now(k170)(x619))(x620))))(later(()=>({c:0,f:[x621,x622]})))); // Array.getInternal
const k236=later(()=>x623=>x624=>field(x624,0)); // Add.add
const k237=later(()=>a=>b=>((a,b)=>a+b)(now(a),now(b))); // Nat.add
const k238=later(()=>null); // Fin
const k239=later(()=>x625=>x626=>x627=>({c:0,f:[later(()=>now(now(k36)(later(()=>now(now(now(k10)(k114))(later(()=>now(now(k178)(x625))(x626))))(later(()=>now(now(k178)(x625))(x627))))))(later(()=>now(now(k119)(later(()=>now(now(k178)(x625))(x626))))(later(()=>now(now(k178)(x625))(x627)))))),later(()=>now(now(now(k251)(x625))(x626))(x627))]})); // instDecidableEqFin
const k240=later(()=>null); // BitVec.decEq._proof_1
const k241=later(()=>x628=>x629=>x630=>x631=>x632=>now(now(now(now(now(k252)(x633=>now(x628)(x633)))(x629))(later(()=>now(x630)(k68))))(later(()=>now(x631)(k68))))(later(()=>now(x632)(k68)))); // Array.compareLex.match_1
const k242=later(()=>null); // Array.compareLex._proof_4
const k243=later(()=>null); // Array.compareLex._proof_6
const k244=later(()=>null); // Array.compareLex.go._proof_1
const k245=later(()=>x634=>x635=>x636=>x637=>{const m=open(now(x637));switch(m.c){case 0:return now([x634,x635,x636].reduce((f,x)=>now(f)(x),r638));case 1:return now([x634,x635,x636,m.f[0]].reduce((f,x)=>now(f)(x),r642));}return none();}); // Nat.rec
const k246=later(()=>x647=>x648=>now(now(k253)(x649=>now(x647)))(x648)); // False.elim
const k247=later(()=>null); // WellFounded.Nat.fix.go._proof_1
const k248=later(()=>null); // WellFounded.Nat.fix._proof_1
const k249=later(()=>a=>b=>((a,b)=>bool(a===b))(now(a),now(b))); // Nat.beq
const k250=later(()=>x650=>x651=>x652=>now(now(now(now(now(k254)(x650))(x653=>null))(x651))(later(()=>now(k255)(x650))))(x652)); // List.get
const k251=later(()=>null); // instDecidableEqFin._proof_1
const k252=later(()=>x654=>x655=>x656=>x657=>x658=>now(now(now(now(now(k256)(x654))(x656))(x657))(x658))(x655)); // Ordering.casesOn
const k253=later(()=>x659=>x660=>none()); // False.rec
const k254=later(()=>x661=>x662=>x663=>x664=>field(later(()=>now(now(now(now(k257)(x661))(x662))(x663))(x664)),0)); // List.brecOn
const k255=later(()=>x665=>x666=>x667=>x668=>now(now(now(now(now(now(now(k258)(x665))(x669=>x670=>null))(x666))(x668))(x671=>x672=>x673=>x674=>now(x671)))(x675=>x676=>x677=>x678=>x679=>field(x679,0)(later(()=>({c:0,f:[x677,later(()=>now(now(now(k259)(later(()=>now(k193)(x677))))(later(()=>now(now(k234)(x665))(x676))))(x678))]})))))(x667)); // List.get._f
const k256=later(()=>x680=>x681=>x682=>x683=>x684=>{const m=open(now(x684));switch(m.c){case 0:return now([x680,x681,x682,x683].reduce((f,x)=>now(f)(x),r685));case 1:return now([x680,x681,x682,x683].reduce((f,x)=>now(f)(x),r690));case 2:return now([x680,x681,x682,x683].reduce((f,x)=>now(f)(x),r695));}return none();}); // Ordering.rec
const k257=later(()=>x700=>x701=>x702=>x703=>now(now(now(now(now(k260)(x700))(x704=>now(now(k261)(later(()=>now(x701)(x704))))(later(()=>now(now(now(k262)(x700))(x701))(x704)))))(later(()=>({c:0,f:[later(()=>now(now(x703)(later(()=>({c:0,f:[]}))))(k111)),k111]}))))(x705=>x706=>x707=>({c:0,f:[later(()=>now(now(x703)(later(()=>({c:1,f:[x705,x706]}))))(x707)),x707]})))(x702)); // List.brecOn.go
const k258=later(()=>x708=>x709=>x710=>x711=>x712=>x713=>now(now(now(now(now(now(k263)(x708))(x714=>null))(x710))(x715=>now(now(k246)(later(()=>now(now(x709)(later(()=>({c:0,f:[]}))))(x715))))(later(()=>now(now(now(now(k264)(later(()=>now(now(k234)(x708))(later(()=>({c:0,f:[]}))))))(x716=>now(k265)))(x715))(x717=>x718=>now(now(now(now(now(now(now(now(k266)(later(()=>now(k193)(x717))))(x719=>x720=>null))(later(()=>now(now(k234)(x708))(later(()=>({c:0,f:[]}))))))(x718))(x721=>now(now(k246)(null))(later(()=>now(now(now(now(now(k267)(k114))(k268))(0n))(later(()=>now(k193)(x717))))(x721)))))(x722=>x723=>x724=>now(now(k246)(null))(later(()=>now(now(now(now(now(k267)(k114))(k268))(0n))(later(()=>now(k193)(x722))))(x724)))))(later(()=>({c:0,f:[]}))))(later(()=>({c:0,f:[]}))))))))(x725=>x726=>x727=>now(now(now(now(k264)(later(()=>now(now(k234)(x708))(later(()=>({c:1,f:[x725,x726]}))))))(x728=>now(now(x709)(later(()=>({c:1,f:[x725,x726]}))))(x728)))(x727))(x729=>x730=>now(now(now(now(now(k269)(x731=>null))(x729))(x732=>now(now(now(x712)(x725))(x726))(x732)))(x733=>x734=>now(now(now(now(x713)(x725))(x726))(x733))(x734)))(x730))))(x711)); // List.get.match_1
const k259=later(()=>null); // Nat.le_of_succ_le_succ
const k260=later(()=>x735=>x736=>x737=>x738=>x739=>{const m=open(now(x739));switch(m.c){case 0:return now([x735,x736,x737,x738].reduce((f,x)=>now(f)(x),r740));case 1:return now([x735,x736,x737,x738,m.f[0],m.f[1]].reduce((f,x)=>now(f)(x),r745));}return none();}); // List.rec
const k261=later(()=>null); // PProd
const k262=later(()=>x752=>x753=>x754=>now(now(now(now(now(k260)(x752))(x755=>null))(k270))(x756=>x757=>x758=>now(now(k261)(later(()=>now(x753)(x757))))(x758)))(x754)); // List.below
const k263=later(()=>x759=>x760=>x761=>x762=>x763=>now(now(now(now(now(k260)(x759))(x760))(x762))(x764=>x765=>x766=>now(now(x763)(x764))(x765)))(x761)); // List.casesOn
const k264=later(()=>x767=>x768=>x769=>x770=>now(now(now(now(k271)(x767))(x768))(x771=>x772=>now(now(x770)(x771))(x772)))(x769)); // Fin.casesOn
const k265=later(()=>null); // False
const k266=later(()=>x773=>x774=>x775=>x776=>x777=>x778=>now(now(now(now(now(now(k272)(x773))(x774))(x777))(x779=>x780=>x781=>now(now(x778)(x779))(x780)))(x775))(x776)); // Nat.le.casesOn
const k267=later(()=>null); // noConfusion_of_Nat
const k268=later(()=>x782=>now(now(now(now(k269)(x783=>now(k114)))(x782))(0n))(x784=>1n)); // Nat.ctorIdx
const k269=later(()=>x785=>x786=>x787=>x788=>now(now(now(now(k245)(x785))(x787))(x789=>x790=>now(x788)(x789)))(x786)); // Nat.casesOn
const k270=later(()=>null); // PUnit
const k271=later(()=>x791=>x792=>x793=>x794=>{const m=open(now(x794));switch(m.c){case 0:return now([x791,x792,x793,m.f[0],m.f[1]].reduce((f,x)=>now(f)(x),r795));}return none();}); // Fin.rec
const k272=later(()=>x801=>x802=>x803=>x804=>x805=>x806=>none()); // Nat.le.rec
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
