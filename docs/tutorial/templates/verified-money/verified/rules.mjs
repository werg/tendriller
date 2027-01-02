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
const forms = {"Ui.Rules":[["mk",3]],"Ui.World":[["mk",6]],"Ui.Tx":[["mk",4]],"Except":[["error",1],["ok",1]]}, kinds = {"People.State":{"fields":[["people",{"list":{"kind":"People.Person"}}],["mine","text"]]},"People.Person":{"fields":[["who","text"],["key","text"],["name","text"]]},"People.Command":{"fields":[["key","text"],["name","text"]]}}, plainForms = {"state":{"kind":"People.State"},"command":{"kind":"People.Command"}};
const bool = b => now(b ? k1 : k2), decided = b => ({ c: 0, f: [bool(b), null] });
const r86=later(()=>x87=>x88=>x89=>now(x88));
const r90=later(()=>x91=>x92=>x93=>now(x93));
const r257=later(()=>x258=>x259=>x260=>x261=>now(x260));
const r262=later(()=>x263=>x264=>x265=>x266=>x267=>x268=>now(now(now(x266)(x267))(x268))(later(()=>now(now(now(now(now(k137)(x263))(x264))(x265))(x266))(x268))));
const k0=later(()=>({c:0,f:[later(()=>({c:0,f:[k3,k4,k5,x0=>x1=>x2=>({c:1,f:[later(()=>now(now(now(k6)(x0))(x1))(x2))]}),later(()=>({c:1,f:["en",later(()=>({c:0,f:[]}))]})),x3=>x4=>now(k7)(x3)]})),later(()=>({c:0,f:[later(()=>({c:0,f:[]})),""]})),x5=>x6=>x7=>now(now(now(now(now(k8)(later(()=>now(now(k9)(k10))(k3))))(later(()=>now(now(now(k11)(k12))(later(()=>now(now(now(k13)(later(()=>now(k14)(x5))))(later(()=>now(k15)(x6))))(x7))))(k1))))(later(()=>now(now(k16)(later(()=>now(now(now(k13)(later(()=>now(k14)(x5))))(later(()=>now(k15)(x6))))(x7))))(k1))))(later(()=>({c:1,f:[later(()=>({c:0,f:[later(()=>now(now(now(now(now(now(k17)(later(()=>now(k18)(k19))))(later(()=>now(k18)(k19))))(later(()=>now(k18)(k19))))(later(()=>now(now(k20)(later(()=>now(k18)(k19))))(later(()=>now(k21)(k19))))))(later(()=>now(now(now(k22)(k19))(x8=>now(now(k23)(later(()=>now(now(now(k24)(k10))(later(()=>now(k25)(x8))))(later(()=>now(k15)(x6))))))(later(()=>now(now(k26)(later(()=>now(now(now(k11)(k10))(later(()=>now(k25)(x8))))(later(()=>now(k15)(x6))))))(later(()=>now(now(k27)(later(()=>now(k25)(x8))))(later(()=>now(k15)(x6)))))))))(later(()=>now(k14)(x5))))))(later(()=>({c:1,f:[later(()=>({c:0,f:[later(()=>now(k15)(x6)),later(()=>now(k28)(x7)),later(()=>now(k29)(x7))]})),later(()=>({c:0,f:[]}))]})))),later(()=>now(k30)(x5))]}))]}))))(later(()=>({c:0,f:["This can’t stand here"]})))]})); // People.rules
const k1=later(()=>({c:1,f:[]})); // Bool.true
const k2=later(()=>({c:0,f:[]})); // Bool.false
const k3=later(()=>null); // People.State
const k4=later(()=>null); // People.Command
const k5=later(()=>x9=>x10=>x11=>now(now(now(now(now(k8)(later(()=>now(k31)(k32))))(later(()=>now(now(k33)(later(()=>now(now(now(k11)(k10))(later(()=>now(k28)(x11))))(later(()=>now(k30)(x9))))))(later(()=>now(now(k33)(later(()=>now(now(now(k11)(k12))(later(()=>now(now(now(k13)(later(()=>now(k14)(x9))))(later(()=>now(k34)(x10))))(x11))))(k1))))(later(()=>now(now(now(k11)(k12))(later(()=>now(now(now(k35)(x9))(later(()=>now(k34)(x10))))(x11))))(k2))))))))(later(()=>now(now(now(now(k36)(later(()=>now(now(now(k11)(k10))(later(()=>now(k28)(x11))))(later(()=>now(k30)(x9))))))(later(()=>now(now(k33)(later(()=>now(now(now(k11)(k12))(later(()=>now(now(now(k13)(later(()=>now(k14)(x9))))(later(()=>now(k34)(x10))))(x11))))(k1))))(later(()=>now(now(now(k11)(k12))(later(()=>now(now(now(k35)(x9))(later(()=>now(k34)(x10))))(x11))))(k2))))))(later(()=>now(now(k27)(later(()=>now(k28)(x11))))(later(()=>now(k30)(x9))))))(later(()=>now(now(now(now(k36)(later(()=>now(now(now(k11)(k12))(later(()=>now(now(now(k13)(later(()=>now(k14)(x9))))(later(()=>now(k34)(x10))))(x11))))(k1))))(later(()=>now(now(now(k11)(k12))(later(()=>now(now(now(k35)(x9))(later(()=>now(k34)(x10))))(x11))))(k2))))(later(()=>now(now(k16)(later(()=>now(now(now(k13)(later(()=>now(k14)(x9))))(later(()=>now(k34)(x10))))(x11))))(k1))))(later(()=>now(now(k16)(later(()=>now(now(now(k35)(x9))(later(()=>now(k34)(x10))))(x11))))(k2))))))))(later(()=>({c:1,f:[later(()=>({c:0,f:[k37,"Let people here pay you",later(()=>({c:1,f:[later(()=>({c:0,f:["They see you as",later(()=>now(k29)(x11))]})),later(()=>({c:1,f:[later(()=>({c:0,f:["Your passkey’s number",later(()=>now(k28)(x11))]})),later(()=>({c:0,f:[]}))]}))]})),later(()=>({c:1,f:["Let them"]}))]}))]}))))(later(()=>({c:0,f:[]})))); // People.means
const k6=later(()=>x12=>x13=>x14=>now(now(now(now(now(k8)(k10))(later(()=>now(now(now(k24)(k10))(later(()=>now(k28)(x14))))(later(()=>now(k30)(x12))))))(later(()=>now(now(k26)(later(()=>now(now(now(k11)(k10))(later(()=>now(k28)(x14))))(later(()=>now(k30)(x12))))))(later(()=>now(now(k27)(later(()=>now(k28)(x14))))(later(()=>now(k30)(x12))))))))("Only the passkey in use here can be given"))(later(()=>now(now(now(now(now(k8)(k10))(later(()=>now(now(now(k11)(k12))(later(()=>now(k38)(later(()=>now(k39)(later(()=>now(k28)(x14))))))))(k1))))(later(()=>now(now(k16)(later(()=>now(k38)(later(()=>now(k39)(later(()=>now(k28)(x14))))))))(k1))))("This device has no passkey for this page yet"))(later(()=>now(now(now(now(now(k8)(k10))(later(()=>now(now(now(k11)(k10))(later(()=>now(k29)(x14))))(""))))(later(()=>now(now(k27)(later(()=>now(k29)(x14))))(""))))("Say what you are called"))(later(()=>now(now(now(now(now(k8)(k10))(later(()=>now(now(now(k11)(k12))(later(()=>now(k38)(later(()=>now(k40)(later(()=>now(k29)(x14))))))))(k1))))(later(()=>now(now(k16)(later(()=>now(k38)(later(()=>now(k40)(later(()=>now(k29)(x14))))))))(k1))))(k41))(later(()=>now(now(now(now(now(k8)(k10))(later(()=>now(now(now(k11)(k12))(later(()=>now(k38)(later(()=>now(k42)(later(()=>now(k29)(x14))))))))(k1))))(later(()=>now(now(k16)(later(()=>now(k38)(later(()=>now(k42)(later(()=>now(k29)(x14))))))))(k1))))("That name is too long"))(later(()=>now(now(now(now(now(k8)(k10))(later(()=>now(now(now(k11)(k12))(later(()=>now(k38)(later(()=>now(now(now(k43)(later(()=>now(k14)(x12))))(later(()=>now(k34)(x13))))(later(()=>now(k28)(x14))))))))(k1))))(later(()=>now(now(k16)(later(()=>now(k38)(later(()=>now(now(now(k43)(later(()=>now(k14)(x12))))(later(()=>now(k34)(x13))))(later(()=>now(k28)(x14))))))))(k1))))("Somebody else here is paid at this passkey already"))("People here see you so already")))))))))))); // People.why
const k7=later(()=>x15=>field(x15,1)); // Ui.Reader.lang
const k8=later(()=>x16=>x17=>x18=>x19=>x20=>now(now(now(now(now(k44)(x16))(x17))(x18))(x21=>now(x19)))(x22=>now(x20))); // ite
const k9=later(()=>null); // Except
const k10=later(()=>null); // String
const k11=later(()=>null); // Eq
const k12=later(()=>null); // Bool
const k13=later(()=>x23=>x24=>x25=>now(now(k45)(later(()=>now(now(k45)(later(()=>now(k39)(later(()=>now(k28)(x25))))))(later(()=>now(k42)(later(()=>now(k29)(x25))))))))(later(()=>now(now(now(k43)(x23))(x24))(later(()=>now(k28)(x25)))))); // People.Command.ok
const k14=later(()=>x26=>field(x26,0)); // People.State.people
const k15=later(()=>x27=>field(x27,1)); // Ui.Tx.who
const k16=later(()=>now(k46)); // instDecidableEqBool
const k17=later(()=>x28=>x29=>x30=>x31=>field(x31,0)); // HAppend.hAppend
const k18=later(()=>null); // List
const k19=later(()=>null); // People.Person
const k20=later(()=>x32=>x33=>({c:0,f:[x34=>x35=>now(now(now(now(k47)(x32))(x33))(x34))(x35)]})); // instHAppendOfAppend
const k21=later(()=>x36=>({c:0,f:[later(()=>now(k48)(x36))]})); // List.instAppend
const k22=later(()=>_=>p=>l=>now(list(items(l).filter(x=>now(now(p)(x)).c===1)))); // List.filter
const k23=later(()=>x37=>x38=>field(x38,0)); // Decidable.decide
const k24=later(()=>x39=>x40=>x41=>now(k49)(later(()=>now(now(now(k11)(x39))(x40))(x41)))); // Ne
const k25=later(()=>x42=>field(x42,0)); // People.Person.who
const k26=later(()=>x43=>x44=>({c:0,f:[later(()=>now(k38)(later(()=>now(now(k23)(x43))(x44)))),later(()=>now(now(k50)(x43))(x44))]})); // instDecidableNot
const k27=later(()=>now(k51)); // instDecidableEqString
const k28=later(()=>x45=>field(x45,0)); // People.Command.key
const k29=later(()=>x46=>field(x46,1)); // People.Command.name
const k30=later(()=>x47=>field(x47,1)); // People.State.mine
const k31=later(()=>null); // Option
const k32=later(()=>null); // Ui.Sentence
const k33=later(()=>null); // And
const k34=later(()=>x48=>field(x48,0)); // Ui.Reader.who
const k35=later(()=>x49=>x50=>x51=>now(now(now(k52)(k19))(later(()=>now(k14)(x49))))(x52=>now(now(k45)(later(()=>now(now(k45)(later(()=>now(now(k23)(later(()=>now(now(now(k11)(k10))(later(()=>now(k25)(x52))))(x50))))(later(()=>now(now(k27)(later(()=>now(k25)(x52))))(x50))))))(later(()=>now(now(k23)(later(()=>now(now(now(k11)(k10))(later(()=>now(k53)(x52))))(later(()=>now(k28)(x51))))))(later(()=>now(now(k27)(later(()=>now(k53)(x52))))(later(()=>now(k28)(x51))))))))))(later(()=>now(now(k23)(later(()=>now(now(now(k11)(k10))(later(()=>now(k54)(x52))))(later(()=>now(k29)(x51))))))(later(()=>now(now(k27)(later(()=>now(k54)(x52))))(later(()=>now(k29)(x51))))))))); // People.State.known
const k36=later(()=>x53=>x54=>x55=>x56=>({c:0,f:[later(()=>now(now(k45)(later(()=>now(now(k23)(x53))(x55))))(later(()=>now(now(k23)(x54))(x56)))),later(()=>now(now(now(now(k55)(x53))(x54))(x55))(x56))]})); // instDecidableAnd
const k37=later(()=>({c:3,f:[]})); // Ui.PlaceKind.sheet
const k38=later(()=>x57=>now(now(now(now(k56)(x58=>now(k12)))(k1))(k2))(x57)); // Bool.not
const k39=later(()=>x59=>now(now(k45)(later(()=>now(now(k23)(later(()=>now(now(now(k11)(k57))(later(()=>now(now(k58)(k59))(later(()=>now(now(k60)(k59))(later(()=>now(k61)(later(()=>now(k62)(x59))))))))))(later(()=>now(now(now(k63)(k57))(64n))(later(()=>now(k64)(64n))))))))(later(()=>now(now(k65)(later(()=>now(now(k58)(k59))(later(()=>now(now(k60)(k59))(later(()=>now(k61)(later(()=>now(k62)(x59))))))))))(later(()=>now(now(now(k63)(k57))(64n))(later(()=>now(k64)(64n))))))))))(later(()=>now(now(now(k66)(k59))(later(()=>now(now(k60)(k59))(later(()=>now(k61)(later(()=>now(k62)(x59))))))))(k67)))); // People.isKey
const k40=later(()=>x60=>now(now(k68)(k2))(x60)); // Ui.safeText
const k41=later(()=>"There are signs in a name here that nobody can see"); // UiKit.UNREADABLE
const k42=later(()=>x61=>now(now(k45)(later(()=>now(now(k45)(later(()=>now(now(k23)(later(()=>now(now(now(k24)(k10))(x61))(""))))(later(()=>now(now(k26)(later(()=>now(now(now(k11)(k10))(x61))(""))))(later(()=>now(now(k27)(x61))(""))))))))(later(()=>now(now(k23)(later(()=>now(now(now(now(k69)(k57))(k70))(later(()=>now(now(k58)(k59))(later(()=>now(now(k60)(k59))(later(()=>now(k61)(later(()=>now(k62)(x61))))))))))(later(()=>now(now(now(k63)(k57))(60n))(later(()=>now(k64)(60n))))))))(later(()=>now(now(k71)(later(()=>now(now(k58)(k59))(later(()=>now(now(k60)(k59))(later(()=>now(k61)(later(()=>now(k62)(x61))))))))))(later(()=>now(now(now(k63)(k57))(60n))(later(()=>now(k64)(60n))))))))))))(later(()=>now(k40)(x61)))); // People.isName
const k43=later(()=>x62=>x63=>x64=>now(now(now(k66)(k19))(x62))(x65=>now(now(k72)(later(()=>now(now(k23)(later(()=>now(now(now(k11)(k10))(later(()=>now(k25)(x65))))(x63))))(later(()=>now(now(k27)(later(()=>now(k25)(x65))))(x63))))))(later(()=>now(now(k23)(later(()=>now(now(now(k24)(k10))(later(()=>now(k53)(x65))))(x64))))(later(()=>now(now(k26)(later(()=>now(now(now(k11)(k10))(later(()=>now(k53)(x65))))(x64))))(later(()=>now(now(k27)(later(()=>now(k53)(x65))))(x64))))))))); // People.isFree
const k44=later(()=>x66=>x67=>x68=>x69=>x70=>now(now(now(now(now(k73)(x71=>null))(later(()=>now(now(k23)(x67))(x68))))(x70))(x69))(later(()=>now(now(k74)(x67))(x68)))); // dite
const k45=later(()=>x72=>x73=>now(now(now(now(k56)(x74=>now(k12)))(k2))(x73))(x72)); // Bool.and
const k46=later(()=>x75=>x76=>({c:0,f:[later(()=>now(now(k75)(x75))(x76)),later(()=>now(now(k76)(x75))(x76))]})); // Bool.decEq
const k47=later(()=>x77=>x78=>field(x78,0)); // Append.append
const k48=later(()=>_=>a=>b=>now(items(a).reduceRight((r,x)=>({c:1,f:[x,r]}),b))); // List.append
const k49=later(()=>x79=>null); // Not
const k50=later(()=>null); // instDecidableNot._proof_1
const k51=later(()=>a=>b=>decided(now(a)===now(b))); // String.decEq
const k52=later(()=>_=>l=>p=>{for(l=now(l);l.c===1;l=now(l.f[1]))if(now(now(p)(l.f[0])).c===1)return bool(true);return bool(false);}); // List.any
const k53=later(()=>x80=>field(x80,1)); // People.Person.key
const k54=later(()=>x81=>field(x81,2)); // People.Person.name
const k55=later(()=>null); // instDecidableAnd._proof_1
const k56=later(()=>x82=>x83=>x84=>x85=>{const m=open(now(x85));switch(m.c){case 0:return now([x82,x83,x84].reduce((f,x)=>now(f)(x),r86));case 1:return now([x82,x83,x84].reduce((f,x)=>now(f)(x),r90));}return none();}); // Bool.rec
const k57=later(()=>null); // Nat
const k58=later(()=>_=>l=>BigInt(items(l).length)); // List.length
const k59=later(()=>null); // UInt8
const k60=later(()=>x94=>x95=>field(x95,0)); // Array.toList
const k61=later(()=>x96=>field(x96,0)); // ByteArray.data
const k62=later(()=>x97=>field(x97,0)); // String.toByteArray
const k63=later(()=>x98=>x99=>x100=>field(x100,0)); // OfNat.ofNat
const k64=later(()=>x101=>({c:0,f:[x101]})); // instOfNatNat
const k65=later(()=>now(k77)); // instDecidableEqNat
const k66=later(()=>_=>l=>p=>{for(l=now(l);l.c===1;l=now(l.f[1]))if(now(now(p)(l.f[0])).c===0)return bool(false);return bool(true);}); // List.all
const k67=later(()=>x102=>now(now(k72)(later(()=>now(now(k45)(later(()=>now(now(k23)(later(()=>now(now(now(now(k69)(k57))(k70))(later(()=>now(now(now(k63)(k57))(48n))(later(()=>now(k64)(48n))))))(later(()=>now(k78)(x102))))))(later(()=>now(now(k71)(later(()=>now(now(now(k63)(k57))(48n))(later(()=>now(k64)(48n))))))(later(()=>now(k78)(x102))))))))(later(()=>now(now(k23)(later(()=>now(now(now(now(k69)(k57))(k70))(later(()=>now(k78)(x102))))(later(()=>now(now(now(k63)(k57))(57n))(later(()=>now(k64)(57n))))))))(later(()=>now(now(k71)(later(()=>now(k78)(x102))))(later(()=>now(now(now(k63)(k57))(57n))(later(()=>now(k64)(57n))))))))))))(later(()=>now(now(k45)(later(()=>now(now(k23)(later(()=>now(now(now(now(k69)(k57))(k70))(later(()=>now(now(now(k63)(k57))(97n))(later(()=>now(k64)(97n))))))(later(()=>now(k78)(x102))))))(later(()=>now(now(k71)(later(()=>now(now(now(k63)(k57))(97n))(later(()=>now(k64)(97n))))))(later(()=>now(k78)(x102))))))))(later(()=>now(now(k23)(later(()=>now(now(now(now(k69)(k57))(k70))(later(()=>now(k78)(x102))))(later(()=>now(now(now(k63)(k57))(102n))(later(()=>now(k64)(102n))))))))(later(()=>now(now(k71)(later(()=>now(k78)(x102))))(later(()=>now(now(now(k63)(k57))(102n))(later(()=>now(k64)(102n)))))))))))); // People.hexDigit
const k68=later(()=>x103=>x104=>now(now(now(k66)(later(()=>now(now(k79)(k80))(k80))))(later(()=>now(now(now(now(k81)(k80))(k80))(later(()=>now(k82)(x104))))(later(()=>({c:1,f:[later(()=>now(k83)(32n)),later(()=>now(k82)(x104))]}))))))(later(()=>now(k84)(x103)))); // Ui.safe
const k69=later(()=>x105=>x106=>field(x106,0)); // LE.le
const k70=later(()=>({c:0,f:[k85]})); // instLENat
const k71=later(()=>a=>b=>((a,b)=>decided(a<=b))(now(a),now(b))); // Nat.decLe
const k72=later(()=>x107=>x108=>now(now(now(now(k56)(x109=>now(k12)))(x108))(k1))(x107)); // Bool.or
const k73=later(()=>x110=>x111=>x112=>x113=>now(now(now(now(k56)(x110))(x112))(x113))(x111)); // Bool.casesOn
const k74=later(()=>null); // Decidable.reflects_decide
const k75=later(()=>x114=>x115=>now(now(now(now(k86)(x116=>now(k12)))(x115))(x117=>now(k38)(x114)))(x118=>now(x114))); // Bool.beq
const k76=later(()=>null); // Bool.decEq._proof_1
const k77=later(()=>a=>b=>((a,b)=>decided(a===b))(now(a),now(b))); // Nat.decEq
const k78=later(()=>x119=>now(now(k87)(later(()=>now(now(now(k63)(k57))(8n))(later(()=>now(k64)(8n))))))(later(()=>now(k88)(x119)))); // UInt8.toNat
const k79=later(()=>null); // Prod
const k80=later(()=>null); // Char
const k81=later(()=>x120=>x121=>now(now(now(now(k89)(x120))(x121))(later(()=>now(now(k79)(x120))(x121))))(later(()=>now(now(k90)(x120))(x121)))); // List.zip
const k82=later(()=>s=>now(listOf(now(s)))); // String.toList
const k83=later(()=>x122=>now(now(now(now(now(k44)(k80))(later(()=>now(k91)(x122))))(later(()=>now(now(now(now(k92)(later(()=>now(now(now(now(k93)(k57))(k94))(x122))(later(()=>now(now(now(k63)(k57))(55296n))(later(()=>now(k64)(55296n))))))))(later(()=>now(now(k33)(later(()=>now(now(now(now(k93)(k57))(k94))(later(()=>now(now(now(k63)(k57))(57343n))(later(()=>now(k64)(57343n))))))(x122))))(later(()=>now(now(now(now(k93)(k57))(k94))(x122))(later(()=>now(now(now(k63)(k57))(1114112n))(later(()=>now(k64)(1114112n))))))))))(later(()=>now(now(k95)(x122))(later(()=>now(now(now(k63)(k57))(55296n))(later(()=>now(k64)(55296n))))))))(later(()=>now(now(now(now(k36)(later(()=>now(now(now(now(k93)(k57))(k94))(later(()=>now(now(now(k63)(k57))(57343n))(later(()=>now(k64)(57343n))))))(x122))))(later(()=>now(now(now(now(k93)(k57))(k94))(x122))(later(()=>now(now(now(k63)(k57))(1114112n))(later(()=>now(k64)(1114112n))))))))(later(()=>now(now(k95)(later(()=>now(now(now(k63)(k57))(57343n))(later(()=>now(k64)(57343n))))))(x122))))(later(()=>now(now(k95)(x122))(later(()=>now(now(now(k63)(k57))(1114112n))(later(()=>now(k64)(1114112n))))))))))))(x123=>now(now(k96)(x122))(x123)))(x124=>({c:0,f:[later(()=>({c:0,f:[later(()=>now(now(now(k97)(later(()=>now(now(now(k63)(k57))(32n))(later(()=>now(k64)(32n))))))(later(()=>now(now(now(k63)(k57))(0n))(later(()=>now(k64)(0n))))))(k98))]})),k99]}))); // Char.ofNat
const k84=later(()=>x125=>x126=>now(now(k72)(later(()=>now(now(k72)(later(()=>now(k100)(later(()=>now(now(now(k101)(k80))(k80))(x126))))))(later(()=>now(now(k45)(x125))(later(()=>now(now(now(now(k102)(k80))(later(()=>now(now(k103)(k80))(k104))))(later(()=>now(now(now(k101)(k80))(k80))(x126))))(later(()=>now(k83)(10n))))))))))(later(()=>now(now(k45)(later(()=>now(now(k45)(later(()=>now(k105)(later(()=>now(now(now(k101)(k80))(k80))(x126))))))(later(()=>now(now(k23)(later(()=>now(now(now(now(k69)(k57))(k70))(later(()=>now(now(now(k63)(k57))(1536n))(later(()=>now(k64)(1536n))))))(later(()=>now(k106)(later(()=>now(now(now(k107)(k80))(k80))(x126))))))))(later(()=>now(now(k71)(later(()=>now(now(now(k63)(k57))(1536n))(later(()=>now(k64)(1536n))))))(later(()=>now(k106)(later(()=>now(now(now(k107)(k80))(k80))(x126))))))))))))(later(()=>now(k38)(later(()=>now(k105)(later(()=>now(now(now(k107)(k80))(k80))(x126)))))))))); // Ui.safeAfter
const k85=later(()=>null); // Nat.le
const k86=later(()=>x127=>x128=>x129=>x130=>now(now(now(now(k73)(x131=>now(x127)(x131)))(x128))(later(()=>now(x129)(k108))))(later(()=>now(x130)(k108)))); // Bool.Internal.and.match_1
const k87=later(()=>x132=>x133=>now(now(k109)(later(()=>now(now(now(now(now(now(k110)(k57))(k57))(k57))(later(()=>now(now(now(k111)(k57))(k57))(later(()=>now(now(k112)(k57))(k113))))))(later(()=>now(now(now(k63)(k57))(2n))(later(()=>now(k64)(2n))))))(x132))))(later(()=>now(now(k114)(x132))(x133)))); // BitVec.toNat
const k88=later(()=>x134=>field(x134,0)); // UInt8.toBitVec
const k89=later(()=>x135=>x136=>x137=>x138=>x139=>x140=>now(now(now(now(now(k115)(x135))(x141=>null))(x139))(later(()=>now(now(now(now(k116)(x135))(x136))(x137))(x138))))(x140)); // List.zipWith
const k90=later(()=>x142=>x143=>x144=>x145=>({c:0,f:[x144,x145]})); // Prod.mk
const k91=later(()=>x146=>now(now(k117)(later(()=>now(now(now(now(k93)(k57))(k94))(x146))(later(()=>now(now(now(k63)(k57))(55296n))(later(()=>now(k64)(55296n))))))))(later(()=>now(now(k33)(later(()=>now(now(now(now(k93)(k57))(k94))(later(()=>now(now(now(k63)(k57))(57343n))(later(()=>now(k64)(57343n))))))(x146))))(later(()=>now(now(now(now(k93)(k57))(k94))(x146))(later(()=>now(now(now(k63)(k57))(1114112n))(later(()=>now(k64)(1114112n)))))))))); // Nat.isValidChar
const k92=later(()=>x147=>x148=>x149=>x150=>({c:0,f:[later(()=>now(now(k72)(later(()=>now(now(k23)(x147))(x149))))(later(()=>now(now(k23)(x148))(x150)))),later(()=>now(now(now(now(k118)(x147))(x148))(x149))(x150))]})); // instDecidableOr
const k93=later(()=>x151=>x152=>field(x152,0)); // LT.lt
const k94=later(()=>({c:0,f:[k119]})); // instLTNat
const k95=later(()=>a=>b=>((a,b)=>decided(a<b))(now(a),now(b))); // Nat.decLt
const k96=later(()=>x153=>x154=>({c:0,f:[later(()=>({c:0,f:[later(()=>now(now(now(k97)(later(()=>now(now(now(k63)(k57))(32n))(later(()=>now(k64)(32n))))))(x153))(later(()=>now(now(k120)(x153))(x154))))]})),x154]})); // Char.ofNatAux
const k97=later(()=>x155=>x156=>x157=>({c:0,f:[later(()=>({c:0,f:[x156,x157]}))]})); // BitVec.ofNatLT
const k98=later(()=>null); // Char.ofNat._proof_1
const k99=later(()=>null); // Char.ofNat._proof_2
const k100=later(()=>x158=>(x159=>now(now(k45)(later(()=>now(now(k45)(later(()=>now(now(k45)(later(()=>now(now(k45)(later(()=>now(now(k45)(later(()=>now(now(k45)(later(()=>now(now(k23)(later(()=>now(now(now(now(k121)(k57))(k70))(x159))(later(()=>now(now(now(k63)(k57))(32n))(later(()=>now(k64)(32n))))))))(later(()=>now(now(k71)(later(()=>now(now(now(k63)(k57))(32n))(later(()=>now(k64)(32n))))))(x159))))))(later(()=>now(now(k23)(later(()=>now(now(now(k24)(k57))(x159))(later(()=>now(now(now(k63)(k57))(127n))(later(()=>now(k64)(127n))))))))(later(()=>now(now(k26)(later(()=>now(now(now(k11)(k57))(x159))(later(()=>now(now(now(k63)(k57))(127n))(later(()=>now(k64)(127n))))))))(later(()=>now(now(k65)(x159))(later(()=>now(now(now(k63)(k57))(127n))(later(()=>now(k64)(127n))))))))))))))(later(()=>now(k38)(later(()=>now(now(k45)(later(()=>now(now(k23)(later(()=>now(now(now(now(k69)(k57))(k70))(later(()=>now(now(now(k63)(k57))(128n))(later(()=>now(k64)(128n))))))(x159))))(later(()=>now(now(k71)(later(()=>now(now(now(k63)(k57))(128n))(later(()=>now(k64)(128n))))))(x159))))))(later(()=>now(now(k23)(later(()=>now(now(now(now(k69)(k57))(k70))(x159))(later(()=>now(now(now(k63)(k57))(159n))(later(()=>now(k64)(159n))))))))(later(()=>now(now(k71)(x159))(later(()=>now(now(now(k63)(k57))(159n))(later(()=>now(k64)(159n))))))))))))))))(later(()=>now(k38)(later(()=>now(now(k45)(later(()=>now(now(k23)(later(()=>now(now(now(now(k69)(k57))(k70))(later(()=>now(now(now(k63)(k57))(8203n))(later(()=>now(k64)(8203n))))))(x159))))(later(()=>now(now(k71)(later(()=>now(now(now(k63)(k57))(8203n))(later(()=>now(k64)(8203n))))))(x159))))))(later(()=>now(now(k23)(later(()=>now(now(now(now(k69)(k57))(k70))(x159))(later(()=>now(now(now(k63)(k57))(8207n))(later(()=>now(k64)(8207n))))))))(later(()=>now(now(k71)(x159))(later(()=>now(now(now(k63)(k57))(8207n))(later(()=>now(k64)(8207n))))))))))))))))(later(()=>now(k38)(later(()=>now(now(k45)(later(()=>now(now(k23)(later(()=>now(now(now(now(k69)(k57))(k70))(later(()=>now(now(now(k63)(k57))(8234n))(later(()=>now(k64)(8234n))))))(x159))))(later(()=>now(now(k71)(later(()=>now(now(now(k63)(k57))(8234n))(later(()=>now(k64)(8234n))))))(x159))))))(later(()=>now(now(k23)(later(()=>now(now(now(now(k69)(k57))(k70))(x159))(later(()=>now(now(now(k63)(k57))(8238n))(later(()=>now(k64)(8238n))))))))(later(()=>now(now(k71)(x159))(later(()=>now(now(now(k63)(k57))(8238n))(later(()=>now(k64)(8238n))))))))))))))))(later(()=>now(k38)(later(()=>now(now(k45)(later(()=>now(now(k23)(later(()=>now(now(now(now(k69)(k57))(k70))(later(()=>now(now(now(k63)(k57))(8294n))(later(()=>now(k64)(8294n))))))(x159))))(later(()=>now(now(k71)(later(()=>now(now(now(k63)(k57))(8294n))(later(()=>now(k64)(8294n))))))(x159))))))(later(()=>now(now(k23)(later(()=>now(now(now(now(k69)(k57))(k70))(x159))(later(()=>now(now(now(k63)(k57))(8297n))(later(()=>now(k64)(8297n))))))))(later(()=>now(now(k71)(x159))(later(()=>now(now(now(k63)(k57))(8297n))(later(()=>now(k64)(8297n))))))))))))))))(later(()=>now(now(k23)(later(()=>now(now(now(k24)(k57))(x159))(later(()=>now(now(now(k63)(k57))(65279n))(later(()=>now(k64)(65279n))))))))(later(()=>now(now(k26)(later(()=>now(now(now(k11)(k57))(x159))(later(()=>now(now(now(k63)(k57))(65279n))(later(()=>now(k64)(65279n))))))))(later(()=>now(now(k65)(x159))(later(()=>now(now(now(k63)(k57))(65279n))(later(()=>now(k64)(65279n))))))))))))(later(()=>now(k106)(x158)))); // Ui.safeChar
const k101=later(()=>x160=>x161=>x162=>field(x162,0)); // Prod.fst
const k102=later(()=>x163=>x164=>field(x164,0)); // BEq.beq
const k103=later(()=>x165=>x166=>({c:0,f:[x167=>x168=>now(now(k23)(later(()=>now(now(now(k11)(x165))(x167))(x168))))(later(()=>now(now(x166)(x167))(x168)))]})); // instBEqOfDecidableEq
const k104=later(()=>x169=>x170=>({c:0,f:[later(()=>now(now(k23)(later(()=>now(now(now(k11)(k122))(later(()=>now(k123)(x169))))(later(()=>now(k123)(x170))))))(later(()=>now(now(k124)(later(()=>now(k123)(x169))))(later(()=>now(k123)(x170)))))),later(()=>now(now(k125)(x169))(x170))]})); // instDecidableEqChar
const k105=later(()=>x171=>now(now(k72)(later(()=>now(now(now(now(k102)(k57))(later(()=>now(now(k103)(k57))(k65))))(later(()=>now(k106)(x171))))(later(()=>now(now(now(k63)(k57))(8204n))(later(()=>now(k64)(8204n))))))))(later(()=>now(now(now(now(k102)(k57))(later(()=>now(now(k103)(k57))(k65))))(later(()=>now(k106)(x171))))(later(()=>now(now(now(k63)(k57))(8205n))(later(()=>now(k64)(8205n)))))))); // Ui.joiner
const k106=later(()=>x172=>now(k126)(later(()=>now(k123)(x172)))); // Char.toNat
const k107=later(()=>x173=>x174=>x175=>field(x175,1)); // Prod.snd
const k108=later(()=>now(k127)); // Unit.unit
const k109=later(()=>x176=>x177=>field(x177,0)); // Fin.val
const k110=later(()=>x178=>x179=>x180=>x181=>field(x181,0)); // HPow.hPow
const k111=later(()=>x182=>x183=>x184=>({c:0,f:[x185=>x186=>now(now(now(now(now(k128)(x182))(x183))(x184))(x185))(x186)]})); // instHPow
const k112=later(()=>x187=>x188=>({c:0,f:[x189=>x190=>now(now(now(now(k129)(x187))(x188))(x189))(x190)]})); // instPowNat
const k113=later(()=>({c:0,f:[k130]})); // instNatPowNat
const k114=later(()=>x191=>x192=>field(x192,0)); // BitVec.toFin
const k115=later(()=>x193=>x194=>x195=>x196=>field(later(()=>now(now(now(now(k131)(x193))(x194))(x195))(x196)),0)); // List.brecOn
const k116=later(()=>x197=>x198=>x199=>x200=>x201=>x202=>x203=>now(now(now(now(now(now(now(now(k132)(x197))(x198))(x204=>x205=>null))(x201))(x203))(x206=>x207=>x208=>x209=>x210=>({c:1,f:[later(()=>now(now(x200)(x206))(x208)),later(()=>field(x210,0)(x209))]})))(x211=>x212=>x213=>({c:0,f:[]})))(x202)); // List.zipWith._f
const k117=later(()=>null); // Or
const k118=later(()=>null); // instDecidableOr._proof_1
const k119=later(()=>x214=>x215=>now(now(k85)(later(()=>now(k133)(x214))))(x215)); // Nat.lt
const k120=later(()=>x216=>now(k134)(x216)); // Char.ofNatAux._private_1
const k121=later(()=>x217=>x218=>x219=>x220=>now(now(now(now(k69)(x217))(x218))(x220))(x219)); // GE.ge
const k122=later(()=>null); // UInt32
const k123=later(()=>x221=>field(x221,0)); // Char.val
const k124=later(()=>now(k135)); // instDecidableEqUInt32
const k125=later(()=>null); // instDecidableEqChar._proof_1
const k126=later(()=>x222=>now(now(k87)(later(()=>now(now(now(k63)(k57))(32n))(later(()=>now(k64)(32n))))))(later(()=>now(k136)(x222)))); // UInt32.toNat
const k127=later(()=>({c:0,f:[]})); // PUnit.unit
const k128=later(()=>x223=>x224=>x225=>field(x225,0)); // Pow.pow
const k129=later(()=>x226=>x227=>field(x227,0)); // NatPow.pow
const k130=later(()=>a=>b=>((a,b)=>a**b)(now(a),now(b))); // Nat.pow
const k131=later(()=>x228=>x229=>x230=>x231=>now(now(now(now(now(k137)(x228))(x232=>now(now(k138)(later(()=>now(x229)(x232))))(later(()=>now(now(now(k139)(x228))(x229))(x232)))))(later(()=>({c:0,f:[later(()=>now(now(x231)(later(()=>({c:0,f:[]}))))(k127)),k127]}))))(x233=>x234=>x235=>({c:0,f:[later(()=>now(now(x231)(later(()=>({c:1,f:[x233,x234]}))))(x235)),x235]})))(x230)); // List.brecOn.go
const k132=later(()=>x236=>x237=>x238=>x239=>x240=>x241=>x242=>now(now(now(now(now(k140)(x236))(x243=>now(now(x238)(x243))(x240)))(x239))(later(()=>now(now(x242)(later(()=>({c:0,f:[]}))))(x240))))(x244=>x245=>now(now(now(now(now(k140)(x237))(x246=>now(now(x238)(later(()=>({c:1,f:[x244,x245]}))))(x246)))(x240))(later(()=>now(now(x242)(later(()=>({c:1,f:[x244,x245]}))))(later(()=>({c:0,f:[]}))))))(x247=>x248=>now(now(now(now(x241)(x244))(x245))(x247))(x248)))); // List.zipWith.match_1
const k133=later(()=>n=>now(n)+1n); // Nat.succ
const k134=later(()=>null); // _private.Init.Prelude.0.isValidChar_UInt32
const k135=later(()=>x249=>x250=>({c:0,f:[later(()=>now(now(k23)(later(()=>now(now(now(k11)(later(()=>now(k141)(later(()=>now(now(now(k63)(k57))(32n))(later(()=>now(k64)(32n))))))))(later(()=>now(k136)(x249))))(later(()=>now(k136)(x250))))))(later(()=>now(now(now(k142)(later(()=>now(now(now(k63)(k57))(32n))(later(()=>now(k64)(32n))))))(later(()=>now(k136)(x249))))(later(()=>now(k136)(x250)))))),later(()=>now(now(k143)(x249))(x250))]})); // UInt32.decEq
const k136=later(()=>x251=>field(x251,0)); // UInt32.toBitVec
const k137=later(()=>x252=>x253=>x254=>x255=>x256=>{const m=open(now(x256));switch(m.c){case 0:return now([x252,x253,x254,x255].reduce((f,x)=>now(f)(x),r257));case 1:return now([x252,x253,x254,x255,m.f[0],m.f[1]].reduce((f,x)=>now(f)(x),r262));}return none();}); // List.rec
const k138=later(()=>null); // PProd
const k139=later(()=>x269=>x270=>x271=>now(now(now(now(now(k137)(x269))(x272=>null))(k144))(x273=>x274=>x275=>now(now(k138)(later(()=>now(x270)(x274))))(x275)))(x271)); // List.below
const k140=later(()=>x276=>x277=>x278=>x279=>x280=>now(now(now(now(now(k137)(x276))(x277))(x279))(x281=>x282=>x283=>now(now(x280)(x281))(x282)))(x278)); // List.casesOn
const k141=later(()=>null); // BitVec
const k142=later(()=>x284=>now(k145)(x284)); // instDecidableEqBitVec
const k143=later(()=>null); // UInt32.decEq._proof_1
const k144=later(()=>null); // PUnit
const k145=later(()=>x285=>x286=>x287=>({c:0,f:[later(()=>now(now(k23)(later(()=>now(now(now(k11)(later(()=>now(k146)(later(()=>now(now(now(now(now(now(k110)(k57))(k57))(k57))(later(()=>now(now(now(k111)(k57))(k57))(later(()=>now(now(k112)(k57))(k113))))))(later(()=>now(now(now(k63)(k57))(2n))(later(()=>now(k64)(2n))))))(x285))))))(later(()=>now(now(k114)(x285))(x286))))(later(()=>now(now(k114)(x285))(x287))))))(later(()=>now(now(now(k147)(later(()=>now(now(now(now(now(now(k110)(k57))(k57))(k57))(later(()=>now(now(now(k111)(k57))(k57))(later(()=>now(now(k112)(k57))(k113))))))(later(()=>now(now(now(k63)(k57))(2n))(later(()=>now(k64)(2n))))))(x285))))(later(()=>now(now(k114)(x285))(x286))))(later(()=>now(now(k114)(x285))(x287)))))),later(()=>now(now(now(k148)(x285))(x286))(x287))]})); // BitVec.decEq
const k146=later(()=>null); // Fin
const k147=later(()=>x288=>x289=>x290=>({c:0,f:[later(()=>now(now(k23)(later(()=>now(now(now(k11)(k57))(later(()=>now(now(k109)(x288))(x289))))(later(()=>now(now(k109)(x288))(x290))))))(later(()=>now(now(k65)(later(()=>now(now(k109)(x288))(x289))))(later(()=>now(now(k109)(x288))(x290)))))),later(()=>now(now(now(k149)(x288))(x289))(x290))]})); // instDecidableEqFin
const k148=later(()=>null); // BitVec.decEq._proof_1
const k149=later(()=>null); // instDecidableEqFin._proof_1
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
