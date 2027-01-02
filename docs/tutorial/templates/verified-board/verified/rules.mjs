// @ts-nocheck Made of the app (ui page Tasks). Its log runs it.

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
const forms = {"Ui.Rules":[["mk",3]],"Ui.World":[["mk",6]],"Ui.Tx":[["mk",4]],"Except":[["error",1],["ok",1]]}, kinds = {"Board.State":{"fields":[["tasks",{"list":{"kind":"Board.Task"}}]]},"Board.Task":{"fields":[["key","text"],["title","text"],["notes","text"],["lane","text"],["by_","text"]]},"Board.Command":{"cases":[["add",["text","text"]],["move",["text","text","text"]],["write",["text","text","text","text","text"]],["remove",["text","text"]]],"plain":false}}, plainForms = {"state":{"kind":"Board.State"},"command":{"kind":"Board.Command"}};
const bool = b => now(b ? k1 : k2), decided = b => ({ c: 0, f: [bool(b), null] });
const r272=later(()=>x273=>x274=>x275=>now(x274));
const r276=later(()=>x277=>x278=>x279=>now(x279));
const r373=later(()=>x374=>x375=>x376=>x377=>x378=>x379=>x380=>now(now(x375)(x379))(x380));
const r381=later(()=>x382=>x383=>x384=>x385=>x386=>x387=>x388=>x389=>now(now(now(x384)(x387))(x388))(x389));
const r390=later(()=>x391=>x392=>x393=>x394=>x395=>x396=>x397=>x398=>x399=>x400=>now(now(now(now(now(x394)(x396))(x397))(x398))(x399))(x400));
const r401=later(()=>x402=>x403=>x404=>x405=>x406=>x407=>x408=>now(now(x406)(x407))(x408));
const r451=later(()=>x452=>x453=>x454=>x455=>now(x454));
const r456=later(()=>x457=>x458=>x459=>x460=>x461=>now(x460)(x461));
const r718=later(()=>x719=>x720=>x721=>now(x720));
const r722=later(()=>x723=>x724=>x725=>x726=>now(now(x725)(x726))(later(()=>now(now(now(now(k279)(x723))(x724))(x725))(x726))));
const r765=later(()=>x766=>x767=>x768=>x769=>now(x767));
const r770=later(()=>x771=>x772=>x773=>x774=>now(x773));
const r775=later(()=>x776=>x777=>x778=>x779=>now(x779));
const r820=later(()=>x821=>x822=>x823=>x824=>now(x823));
const r825=later(()=>x826=>x827=>x828=>x829=>x830=>x831=>now(now(now(x829)(x830))(x831))(later(()=>now(now(now(now(now(k296)(x826))(x827))(x828))(x829))(x831))));
const r875=later(()=>x876=>x877=>x878=>x879=>x880=>now(now(x878)(x879))(x880));
const k0=later(()=>({c:0,f:[later(()=>({c:0,f:[k3,k4,x0=>x1=>now(now(now(k5)(later(()=>now(k6)(later(()=>now(k7)(x1))))))(x0))(later(()=>now(k8)(x1))),x2=>x3=>now(now(now(k9)(later(()=>now(k6)(later(()=>now(k7)(x3))))))(x2))(later(()=>now(k8)(x3))),later(()=>({c:1,f:["en",later(()=>({c:1,f:["de",later(()=>({c:0,f:[]}))]}))]})),x4=>x5=>now(k7)(x4)]})),later(()=>({c:0,f:[later(()=>({c:0,f:[]}))]})),x6=>x7=>x8=>now(now(now(now(now(now(k10)(x9=>now(now(k11)(k12))(k3)))(x8))(x10=>x11=>now(now(now(now(now(k13)(later(()=>now(now(k11)(k12))(k3))))(later(()=>now(now(now(k14)(k12))(x10))(""))))(later(()=>now(now(k15)(x10))(""))))(later(()=>({c:0,f:[k16]}))))(later(()=>now(now(now(now(now(k13)(later(()=>now(now(k11)(k12))(k3))))(later(()=>now(now(now(k14)(k17))(later(()=>now(k18)(later(()=>now(k19)(x11))))))(k1))))(later(()=>now(now(k20)(later(()=>now(k18)(later(()=>now(k19)(x11))))))(k1))))(later(()=>({c:0,f:["There is no such lane"]}))))(later(()=>now(now(now(now(now(k13)(later(()=>now(now(k11)(k12))(k3))))(later(()=>now(now(now(k14)(k17))(later(()=>now(now(k21)(k22))(later(()=>now(now(k23)(x6))(later(()=>now(k24)(x7))))))))(k1))))(later(()=>now(now(k20)(later(()=>now(now(k21)(k22))(later(()=>now(now(k23)(x6))(later(()=>now(k24)(x7))))))))(k1))))(later(()=>({c:0,f:["That card is there"]}))))(later(()=>({c:1,f:[later(()=>({c:0,f:[later(()=>now(now(now(now(now(now(k25)(later(()=>now(k26)(k22))))(later(()=>now(k26)(k22))))(later(()=>now(k26)(k22))))(later(()=>now(now(k27)(later(()=>now(k26)(k22))))(later(()=>now(k28)(k22))))))(later(()=>now(k29)(x6))))(later(()=>({c:1,f:[later(()=>({c:0,f:[later(()=>now(k24)(x7)),x10,"",x11,later(()=>now(k30)(x7))]})),later(()=>({c:0,f:[]}))]}))))]}))]})))))))))(x12=>x13=>x14=>now(now(now(now(now(k13)(later(()=>now(now(k11)(k12))(k3))))(later(()=>now(now(now(k14)(k17))(later(()=>now(k19)(x14))))(k1))))(later(()=>now(now(k20)(later(()=>now(k19)(x14))))(k1))))(later(()=>now(now(now(now(k31)(x6))(x12))(x15=>now(now(now(now(k32)(k12))(later(()=>now(now(k33)(k12))(later(()=>now(now(k34)(k12))(later(()=>now(now(k35)(k12))(k36))))))))(later(()=>now(k37)(x15))))(x13)))(x16=>({c:0,f:[later(()=>now(k38)(x16)),later(()=>now(k37)(x16)),later(()=>now(k39)(x16)),x14,later(()=>now(k40)(x16))]})))))(later(()=>({c:0,f:["There is no such lane"]})))))(x17=>x18=>x19=>x20=>x21=>now(now(now(now(now(k13)(later(()=>now(now(k11)(k12))(k3))))(later(()=>now(now(now(k14)(k12))(x20))(""))))(later(()=>now(now(k15)(x20))(""))))(later(()=>({c:0,f:[k16]}))))(later(()=>now(now(now(now(k31)(x6))(x17))(x22=>now(now(k41)(later(()=>now(now(now(now(k32)(k12))(later(()=>now(now(k33)(k12))(later(()=>now(now(k34)(k12))(later(()=>now(now(k35)(k12))(k36))))))))(later(()=>now(k37)(x22))))(x18))))(later(()=>now(now(now(now(k32)(k12))(later(()=>now(now(k33)(k12))(later(()=>now(now(k34)(k12))(later(()=>now(now(k35)(k12))(k36))))))))(later(()=>now(k39)(x22))))(x19)))))(x23=>({c:0,f:[later(()=>now(k38)(x23)),x20,x21,later(()=>now(k42)(x23)),later(()=>now(k40)(x23))]}))))))(x24=>x25=>now(now(now(now(k43)(x26=>now(now(k11)(k12))(k3)))(later(()=>now(now(k23)(x6))(x24))))(x27=>({c:0,f:["There is no such card"]})))(x28=>now(now(now(now(now(k13)(later(()=>now(now(k11)(k12))(k3))))(later(()=>now(now(now(k44)(k12))(later(()=>now(k37)(x28))))(x25))))(later(()=>now(now(k45)(later(()=>now(now(now(k14)(k12))(later(()=>now(k37)(x28))))(x25))))(later(()=>now(now(k15)(later(()=>now(k37)(x28))))(x25))))))(later(()=>({c:0,f:[k46]}))))(later(()=>now(now(now(now(now(k13)(later(()=>now(now(k11)(k12))(k3))))(later(()=>now(now(now(k14)(k12))(later(()=>now(k40)(x28))))(later(()=>now(k30)(x7))))))(later(()=>now(now(k15)(later(()=>now(k40)(x28))))(later(()=>now(k30)(x7))))))(later(()=>({c:1,f:[later(()=>({c:0,f:[later(()=>now(now(now(k47)(k22))(x29=>now(now(k48)(later(()=>now(now(now(k44)(k12))(later(()=>now(k38)(x29))))(x24))))(later(()=>now(now(k45)(later(()=>now(now(now(k14)(k12))(later(()=>now(k38)(x29))))(x24))))(later(()=>now(now(k15)(later(()=>now(k38)(x29))))(x24)))))))(later(()=>now(k29)(x6))))]}))]}))))(later(()=>({c:0,f:[k49]})))))))]})); // Board.rules
const k1=later(()=>({c:1,f:[]})); // Bool.true
const k2=later(()=>({c:0,f:[]})); // Bool.false
const k3=later(()=>null); // Board.State
const k4=later(()=>null); // Board.Command
const k5=later(()=>x30=>x31=>x32=>x33=>now(now(now(now(now(now(k10)(x34=>now(k50)(k51)))(x33))(x35=>x36=>now(now(now(now(k52)(x37=>now(k50)(k51)))(later(()=>now(now(k53)(x30))(x36))))(x38=>now(now(now(now(now(k13)(later(()=>now(k50)(k51))))(later(()=>now(now(now(k44)(k12))(x35))(""))))(later(()=>now(now(k45)(later(()=>now(now(now(k14)(k12))(x35))(""))))(later(()=>now(now(k15)(x35))(""))))))(later(()=>({c:1,f:[later(()=>({c:0,f:[k54,later(()=>now(k55)(x30)),later(()=>({c:1,f:[later(()=>({c:0,f:[later(()=>now(k56)(x30)),x35]})),later(()=>({c:0,f:[]}))]})),later(()=>({c:1,f:[later(()=>now(now(now(now(now(now(k25)(k12))(k12))(k12))(later(()=>now(now(k27)(k12))(k57))))(later(()=>now(k58)(x30))))(x38))]}))]}))]}))))(later(()=>({c:0,f:[]})))))(x39=>({c:0,f:[]}))))(x40=>x41=>x42=>now(now(now(now(now(k59)(x43=>x44=>now(k50)(k51)))(later(()=>now(now(k23)(x31))(x40))))(later(()=>now(now(k53)(x30))(x42))))(x45=>x46=>now(now(now(now(now(k13)(later(()=>now(k50)(k51))))(later(()=>now(now(now(k44)(k12))(later(()=>now(k37)(x45))))(x41))))(later(()=>now(now(k45)(later(()=>now(now(now(k14)(k12))(later(()=>now(k37)(x45))))(x41))))(later(()=>now(now(k15)(later(()=>now(k37)(x45))))(x41))))))(later(()=>({c:0,f:[]}))))(later(()=>now(now(now(now(now(k13)(later(()=>now(k50)(k51))))(later(()=>now(now(now(k14)(k17))(later(()=>now(now(now(k60)(x31))(x40))(x41))))(k1))))(later(()=>now(now(k20)(later(()=>now(now(now(k60)(x31))(x40))(x41))))(k1))))(later(()=>({c:1,f:[later(()=>({c:0,f:[k61,later(()=>now(k62)(x30)),later(()=>({c:1,f:[later(()=>({c:0,f:[later(()=>now(k63)(x30)),x41]})),later(()=>({c:1,f:[later(()=>({c:0,f:[later(()=>now(k64)(x30)),x46]})),later(()=>({c:0,f:[]}))]}))]})),later(()=>({c:0,f:[]}))]}))]}))))(later(()=>({c:1,f:[later(()=>({c:0,f:[k65,later(()=>now(k62)(x30)),later(()=>({c:1,f:[later(()=>({c:0,f:[later(()=>now(k64)(x30)),x46]})),later(()=>now(now(k66)(x45))(x30))]})),later(()=>({c:1,f:[later(()=>now(k67)(x30))]}))]}))]})))))))(x47=>x48=>({c:0,f:[]}))))(x49=>x50=>x51=>x52=>x53=>now(now(now(now(k68)(x54=>now(k50)(k51)))(later(()=>now(now(k23)(x31))(x49))))(x55=>now(now(now(now(now(k13)(later(()=>now(k50)(k51))))(later(()=>now(now(k69)(later(()=>now(now(now(k44)(k12))(later(()=>now(k37)(x55))))(x50))))(later(()=>now(now(k69)(later(()=>now(now(now(k44)(k12))(later(()=>now(k39)(x55))))(x51))))(later(()=>now(now(now(k14)(k12))(x52))(""))))))))(later(()=>now(now(now(now(k70)(later(()=>now(now(now(k44)(k12))(later(()=>now(k37)(x55))))(x50))))(later(()=>now(now(k69)(later(()=>now(now(now(k44)(k12))(later(()=>now(k39)(x55))))(x51))))(later(()=>now(now(now(k14)(k12))(x52))(""))))))(later(()=>now(now(k45)(later(()=>now(now(now(k14)(k12))(later(()=>now(k37)(x55))))(x50))))(later(()=>now(now(k15)(later(()=>now(k37)(x55))))(x50))))))(later(()=>now(now(now(now(k70)(later(()=>now(now(now(k44)(k12))(later(()=>now(k39)(x55))))(x51))))(later(()=>now(now(now(k14)(k12))(x52))(""))))(later(()=>now(now(k45)(later(()=>now(now(now(k14)(k12))(later(()=>now(k39)(x55))))(x51))))(later(()=>now(now(k15)(later(()=>now(k39)(x55))))(x51))))))(later(()=>now(now(k15)(x52))(""))))))))(later(()=>({c:0,f:[]}))))(later(()=>now(now(now(now(now(k13)(later(()=>now(k50)(k51))))(later(()=>now(now(now(k14)(k17))(later(()=>now(now(now(k60)(x31))(x49))(x50))))(k1))))(later(()=>now(now(k20)(later(()=>now(now(now(k60)(x31))(x49))(x50))))(k1))))(later(()=>({c:1,f:[later(()=>({c:0,f:[k54,later(()=>now(now(now(now(now(now(k25)(k12))(k12))(k12))(later(()=>now(now(k27)(k12))(k57))))(later(()=>now(k71)(x30))))(x50)),later(()=>({c:1,f:[later(()=>({c:0,f:[later(()=>now(k56)(x30)),x52]})),later(()=>({c:1,f:[later(()=>({c:0,f:[later(()=>now(k72)(x30)),x53]})),later(()=>({c:0,f:[]}))]}))]})),later(()=>({c:1,f:[later(()=>now(k73)(x30))]}))]}))]}))))(later(()=>({c:1,f:[later(()=>({c:0,f:[k65,later(()=>now(k74)(x30)),later(()=>({c:1,f:[later(()=>({c:0,f:[later(()=>now(k75)(x30)),x52]})),later(()=>({c:1,f:[later(()=>({c:0,f:[later(()=>now(k76)(x30)),x53]})),later(()=>now(now(k66)(x55))(x30))]}))]})),later(()=>({c:1,f:[later(()=>now(k73)(x30))]}))]}))]})))))))(x56=>({c:0,f:[]}))))(x57=>x58=>now(now(now(now(k68)(x59=>now(k50)(k51)))(later(()=>now(now(k23)(x31))(x57))))(x60=>now(now(now(now(now(k13)(later(()=>now(k50)(k51))))(later(()=>now(now(k69)(later(()=>now(now(now(k44)(k12))(later(()=>now(k37)(x60))))(x58))))(later(()=>now(now(now(k44)(k12))(later(()=>now(k40)(x60))))(x32))))))(later(()=>now(now(now(now(k70)(later(()=>now(now(now(k44)(k12))(later(()=>now(k37)(x60))))(x58))))(later(()=>now(now(now(k44)(k12))(later(()=>now(k40)(x60))))(x32))))(later(()=>now(now(k45)(later(()=>now(now(now(k14)(k12))(later(()=>now(k37)(x60))))(x58))))(later(()=>now(now(k15)(later(()=>now(k37)(x60))))(x58))))))(later(()=>now(now(k45)(later(()=>now(now(now(k14)(k12))(later(()=>now(k40)(x60))))(x32))))(later(()=>now(now(k15)(later(()=>now(k40)(x60))))(x32))))))))(later(()=>({c:0,f:[]}))))(later(()=>now(now(now(now(now(k13)(later(()=>now(k50)(k51))))(later(()=>now(now(now(k14)(k17))(later(()=>now(now(now(k60)(x31))(x57))(x58))))(k1))))(later(()=>now(now(k20)(later(()=>now(now(now(k60)(x31))(x57))(x58))))(k1))))(later(()=>({c:1,f:[later(()=>({c:0,f:[k61,later(()=>now(now(now(now(now(now(k25)(k12))(k12))(k12))(later(()=>now(now(k27)(k12))(k57))))(later(()=>now(k77)(x30))))(x58)),later(()=>({c:0,f:[]})),later(()=>({c:0,f:[]}))]}))]}))))(later(()=>({c:1,f:[later(()=>({c:0,f:[k65,later(()=>now(k78)(x30)),later(()=>now(now(k66)(x60))(x30)),later(()=>({c:1,f:[later(()=>now(k79)(x30))]}))]}))]})))))))(x61=>({c:0,f:[]})))); // Board.means
const k6=later(()=>x62=>now(now(now(now(now(k13)(k80))(later(()=>now(now(now(k14)(k12))(x62))("de"))))(later(()=>now(now(k15)(x62))("de"))))(k81))(k82)); // Board.words
const k7=later(()=>x63=>field(x63,1)); // Ui.Reader.lang
const k8=later(()=>x64=>field(x64,0)); // Ui.Reader.who
const k9=later(()=>x65=>x66=>x67=>x68=>now(now(now(now(now(now(k10)(x69=>now(k50)(k12)))(x68))(x70=>x71=>now(now(now(now(now(k13)(later(()=>now(k50)(k12))))(later(()=>now(now(now(k14)(k12))(x70))(""))))(later(()=>now(now(k15)(x70))(""))))(later(()=>({c:1,f:[later(()=>now(k83)(x65))]}))))(later(()=>({c:0,f:[]})))))(x72=>x73=>x74=>({c:0,f:[]})))(x75=>x76=>x77=>x78=>x79=>now(now(now(now(now(k13)(later(()=>now(k50)(k12))))(later(()=>now(now(now(k14)(k12))(x78))(""))))(later(()=>now(now(k15)(x78))(""))))(later(()=>({c:1,f:[later(()=>now(k83)(x65))]}))))(later(()=>({c:0,f:[]})))))(x80=>x81=>now(now(now(now(k68)(x82=>now(k50)(k12)))(later(()=>now(now(k23)(x66))(x80))))(x83=>now(now(now(now(now(k13)(later(()=>now(k50)(k12))))(later(()=>now(now(now(k14)(k12))(later(()=>now(k40)(x83))))(x67))))(later(()=>now(now(k15)(later(()=>now(k40)(x83))))(x67))))(later(()=>({c:0,f:[]}))))(later(()=>({c:1,f:[later(()=>now(k84)(x65))]})))))(x84=>({c:0,f:[]})))); // Board.why
const k10=later(()=>x85=>x86=>x87=>x88=>x89=>x90=>now(now(now(now(now(now(k85)(x91=>now(x85)(x91)))(x86))(x92=>x93=>now(now(x87)(x92))(x93)))(x94=>x95=>x96=>now(now(now(x88)(x94))(x95))(x96)))(x97=>x98=>x99=>x100=>x101=>now(now(now(now(now(x89)(x97))(x98))(x99))(x100))(x101)))(x102=>x103=>now(now(x90)(x102))(x103))); // Board.means.match_8
const k11=later(()=>null); // Except
const k12=later(()=>null); // String
const k13=later(()=>x104=>x105=>x106=>x107=>x108=>now(now(now(now(now(k86)(x104))(x105))(x106))(x109=>now(x107)))(x110=>now(x108))); // ite
const k14=later(()=>null); // Eq
const k15=later(()=>now(k87)); // instDecidableEqString
const k16=later(()=>"A card needs a title"); // Board.untitled
const k17=later(()=>null); // Bool
const k18=later(()=>x111=>now(now(now(now(k88)(x112=>now(k17)))(k1))(k2))(x111)); // Bool.not
const k19=later(()=>x113=>now(now(now(k89)(k90))(later(()=>now(k91)(k82))))(x114=>now(now(k48)(later(()=>now(now(now(k14)(k12))(later(()=>now(k92)(x114))))(x113))))(later(()=>now(now(k15)(later(()=>now(k92)(x114))))(x113))))); // Board.isLane
const k20=later(()=>now(k93)); // instDecidableEqBool
const k21=later(()=>x115=>x116=>now(now(now(now(now(k94)(x115))(x117=>now(k17)))(x116))(x118=>now(k1)))(x119=>now(k2))); // Option.isSome
const k22=later(()=>null); // Board.Task
const k23=later(()=>x120=>x121=>now(now(now(k95)(k22))(x122=>now(now(k48)(later(()=>now(now(now(k14)(k12))(later(()=>now(k38)(x122))))(x121))))(later(()=>now(now(k15)(later(()=>now(k38)(x122))))(x121)))))(later(()=>now(k29)(x120)))); // Board.State.find
const k24=later(()=>x123=>field(x123,2)); // Ui.Tx.id
const k25=later(()=>x124=>x125=>x126=>x127=>field(x127,0)); // HAppend.hAppend
const k26=later(()=>null); // List
const k27=later(()=>x128=>x129=>({c:0,f:[x130=>x131=>now(now(now(now(k96)(x128))(x129))(x130))(x131)]})); // instHAppendOfAppend
const k28=later(()=>x132=>({c:0,f:[later(()=>now(k97)(x132))]})); // List.instAppend
const k29=later(()=>x133=>field(x133,0)); // Board.State.tasks
const k30=later(()=>x134=>field(x134,1)); // Ui.Tx.who
const k31=later(()=>x135=>x136=>x137=>x138=>now(now(now(now(k43)(x139=>now(now(k11)(k12))(k3)))(later(()=>now(now(k23)(x135))(x136))))(x140=>({c:0,f:["There is no such card"]})))(x141=>now(now(now(now(now(k13)(later(()=>now(now(k11)(k12))(k3))))(later(()=>now(now(now(k14)(k17))(later(()=>now(k18)(later(()=>now(x137)(x141))))))(k1))))(later(()=>now(now(k20)(later(()=>now(k18)(later(()=>now(x137)(x141))))))(k1))))(later(()=>({c:0,f:[k46]}))))(later(()=>({c:1,f:[later(()=>({c:0,f:[later(()=>now(now(now(now(k98)(k22))(k22))(x142=>now(now(now(now(now(k13)(k22))(later(()=>now(now(now(k14)(k12))(later(()=>now(k38)(x142))))(x136))))(later(()=>now(now(k15)(later(()=>now(k38)(x142))))(x136))))(later(()=>now(x138)(x142))))(x142)))(later(()=>now(k29)(x135))))]}))]}))))); // Board.change
const k32=later(()=>x143=>x144=>field(x144,0)); // BEq.beq
const k33=later(()=>x145=>x146=>field(x146,2)); // Std.PreorderPackage.toBEq
const k34=later(()=>x147=>x148=>field(x148,0)); // Std.LinearPreorderPackage.toPreorderPackage
const k35=later(()=>x149=>x150=>field(x150,0)); // Std.LinearOrderPackage.toLinearPreorderPackage
const k36=later(()=>now(now(k99)(k12))(later(()=>({c:0,f:[later(()=>({c:0,f:[later(()=>({c:0,f:[later(()=>now(now(k100)(later(()=>now(k101)(k12))))(k102)),later(()=>now(now(k100)(later(()=>now(now(k103)(k12))(later(()=>now(now(k100)(later(()=>now(k101)(k12))))(k102))))))(k104)),later(()=>(x151=>now(now(k100)(later(()=>now(k105)(k12))))(k106))(later(()=>now(now(k100)(later(()=>now(k101)(k12))))(k102)))),later(()=>(x152=>(x153=>now(now(k100)(later(()=>now(k107)(k12))))(later(()=>now(now(k108)(k12))(k15))))(later(()=>now(now(k100)(later(()=>now(now(k103)(k12))(later(()=>now(now(k100)(later(()=>now(k101)(k12))))(k102))))))(k104))))(later(()=>now(now(k100)(later(()=>now(k101)(k12))))(k102)))),k109,later(()=>(x154=>(x155=>(x156=>(x157=>now(now(k100)(later(()=>now(now(k110)(k12))(x156))))(k111))(k109))(later(()=>now(now(k100)(later(()=>now(k105)(k12))))(k106))))(later(()=>now(now(k100)(later(()=>now(now(k103)(k12))(later(()=>now(now(k100)(later(()=>now(k101)(k12))))(k102))))))(k104))))(later(()=>now(now(k100)(later(()=>now(k101)(k12))))(k102)))),k112,k113,k114]})),later(()=>(x158=>(x159=>now(now(k100)(later(()=>now(k115)(k12))))(k116))(later(()=>now(now(k100)(later(()=>now(now(k103)(k12))(later(()=>now(now(k100)(later(()=>now(k101)(k12))))(k102))))))(k104))))(later(()=>now(now(k100)(later(()=>now(k101)(k12))))(k102)))),k117,k118,k119]})),k120,later(()=>(x160=>(x161=>now(now(now(k121)(k12))(x160))(x161))(later(()=>now(now(k100)(later(()=>now(now(k103)(k12))(later(()=>now(now(k100)(later(()=>now(k101)(k12))))(k102))))))(k104))))(later(()=>now(now(k100)(later(()=>now(k101)(k12))))(k102)))),later(()=>(x162=>(x163=>now(now(now(k122)(k12))(x162))(x163))(later(()=>now(now(k100)(later(()=>now(now(k103)(k12))(later(()=>now(now(k100)(later(()=>now(k101)(k12))))(k102))))))(k104))))(later(()=>now(now(k100)(later(()=>now(k101)(k12))))(k102)))),k123,k124]})))); // String.instLinearOrderPackage
const k37=later(()=>x164=>field(x164,1)); // Board.Task.title
const k38=later(()=>x165=>field(x165,0)); // Board.Task.key
const k39=later(()=>x166=>field(x166,2)); // Board.Task.notes
const k40=later(()=>x167=>field(x167,4)); // Board.Task.by_
const k41=later(()=>x168=>x169=>now(now(now(now(k88)(x170=>now(k17)))(k2))(x169))(x168)); // Bool.and
const k42=later(()=>x171=>field(x171,3)); // Board.Task.lane
const k43=later(()=>x172=>x173=>x174=>x175=>now(now(now(now(now(k125)(k22))(x176=>now(x172)(x176)))(x173))(later(()=>now(x174)(k126))))(x177=>now(x175)(x177))); // Board.change.match_1
const k44=later(()=>x178=>x179=>x180=>now(k127)(later(()=>now(now(now(k14)(x178))(x179))(x180)))); // Ne
const k45=later(()=>x181=>x182=>({c:0,f:[later(()=>now(k18)(later(()=>now(now(k48)(x181))(x182)))),later(()=>now(now(k128)(x181))(x182))]})); // instDecidableNot
const k46=later(()=>"This card was changed before your edit arrived"); // Board.changed
const k47=later(()=>_=>p=>l=>now(list(items(l).filter(x=>now(now(p)(x)).c===1)))); // List.filter
const k48=later(()=>x183=>x184=>field(x184,0)); // Decidable.decide
const k49=later(()=>"Only whoever wrote a card can remove it"); // Board.notYours
const k50=later(()=>null); // Option
const k51=later(()=>null); // Ui.Sentence
const k52=later(()=>x185=>x186=>x187=>x188=>now(now(now(now(now(k125)(k12))(x189=>now(x185)(x189)))(x186))(later(()=>now(x188)(k126))))(x190=>now(x187)(x190))); // Board.means.match_1
const k53=later(()=>x191=>x192=>now(now(now(now(k129)(k90))(k12))(x193=>now(k130)(x193)))(later(()=>now(now(now(k95)(k90))(x194=>now(now(k48)(later(()=>now(now(now(k14)(k12))(later(()=>now(k92)(x194))))(x192))))(later(()=>now(now(k15)(later(()=>now(k92)(x194))))(x192)))))(later(()=>now(k91)(x191)))))); // Board.laneLabel
const k54=later(()=>({c:2,f:[]})); // Ui.PlaceKind.form
const k55=later(()=>x195=>field(x195,14)); // Board.Words.newCard
const k56=later(()=>x196=>field(x196,9)); // Board.Words.title
const k57=later(()=>({c:0,f:[x197=>x198=>now(now(k131)(x197))(x198)]})); // instAppendString
const k58=later(()=>x199=>field(x199,15)); // Board.Words.addTo
const k59=later(()=>x200=>x201=>x202=>x203=>x204=>now(now(now(now(now(k132)(k22))(x205=>now(now(x200)(x205))(x202)))(x201))(x206=>now(now(now(now(now(k132)(k12))(x207=>now(now(x200)(later(()=>({c:1,f:[x206]}))))(x207)))(x202))(x208=>now(now(x203)(x206))(x208)))(x209=>now(now(x204)(later(()=>({c:1,f:[x206]}))))(x202))))(x210=>now(now(x204)(x201))(x202))); // Board.means.match_3
const k60=later(()=>x211=>x212=>x213=>now(now(now(k133)(k22))(later(()=>now(k29)(x211))))(x214=>now(now(k48)(null))(later(()=>now(now(now(now(k134)(later(()=>now(now(now(k14)(k12))(later(()=>now(k37)(x214))))(x213))))(x215=>now(now(now(k14)(k12))(later(()=>now(k38)(x214))))(x212)))(later(()=>now(now(k15)(later(()=>now(k37)(x214))))(x213))))(x216=>now(now(k15)(later(()=>now(k38)(x214))))(x212)))))); // Board.State.only
const k61=later(()=>({c:0,f:[]})); // Ui.PlaceKind.action
const k62=later(()=>x217=>field(x217,16)); // Board.Words.moveCard
const k63=later(()=>x218=>field(x218,5)); // Board.Words.card
const k64=later(()=>x219=>field(x219,13)); // Board.Words.to_
const k65=later(()=>({c:3,f:[]})); // Ui.PlaceKind.sheet
const k66=later(()=>x220=>x221=>({c:1,f:[later(()=>({c:0,f:[later(()=>now(k63)(x221)),later(()=>now(k37)(x220))]})),later(()=>({c:1,f:[later(()=>({c:0,f:[later(()=>now(k135)(x221)),later(()=>now(now(now(k136)(k12))(later(()=>now(now(k53)(x221))(later(()=>now(k42)(x220))))))(later(()=>now(k42)(x220))))]})),later(()=>({c:1,f:[later(()=>({c:0,f:[later(()=>now(k137)(x221)),later(()=>now(k39)(x220))]})),later(()=>({c:1,f:[later(()=>({c:0,f:[later(()=>now(k138)(x221)),later(()=>now(k38)(x220))]})),later(()=>({c:0,f:[]}))]}))]}))]}))]})); // Board.Task.which
const k67=later(()=>x222=>field(x222,17)); // Board.Words.move
const k68=later(()=>x223=>x224=>x225=>x226=>now(now(now(now(now(k125)(k22))(x227=>now(x223)(x227)))(x224))(later(()=>now(x226)(k126))))(x228=>now(x225)(x228))); // Board.means.match_6
const k69=later(()=>null); // Or
const k70=later(()=>x229=>x230=>x231=>x232=>({c:0,f:[later(()=>now(now(k139)(later(()=>now(now(k48)(x229))(x231))))(later(()=>now(now(k48)(x230))(x232)))),later(()=>now(now(now(now(k140)(x229))(x230))(x231))(x232))]})); // instDecidableOr
const k71=later(()=>x233=>field(x233,18)); // Board.Words.editing
const k72=later(()=>x234=>field(x234,10)); // Board.Words.notes
const k73=later(()=>x235=>field(x235,20)); // Board.Words.save
const k74=later(()=>x236=>field(x236,19)); // Board.Words.editCard
const k75=later(()=>x237=>field(x237,11)); // Board.Words.newTitle
const k76=later(()=>x238=>field(x238,12)); // Board.Words.newNotes
const k77=later(()=>x239=>field(x239,21)); // Board.Words.removing
const k78=later(()=>x240=>field(x240,22)); // Board.Words.removeCard
const k79=later(()=>x241=>field(x241,23)); // Board.Words.remove
const k80=later(()=>null); // Board.Words
const k81=later(()=>({c:0,f:["de","Zu tun","In Arbeit","Prüfung","Fertig","Karte","Liegt in","Ihre Notizen","Ihre Nummer","Titel","Notizen","Neuer Titel","Neue Notizen","Nach","Neue Karte","Anlegen unter ","Karte verschieben","Verschieben","Karte bearbeiten: ","Karte bearbeiten","Speichern","Entfernen: ","Karte entfernen","Entfernen","Eine Karte braucht einen Titel","Nur wer eine Karte geschrieben hat, kann sie entfernen","Diese Karte wurde geändert, bevor deine Änderung ankam"]})); // Board.german
const k82=later(()=>({c:0,f:["en","To do","Doing","Review","Done","Card","In","Its notes","Its number","Title","Notes","New title","New notes","To","New card","Add to ","Move card","Move","Edit card: ","Edit card","Save","Remove ","Remove card","Remove",k16,k49,k46]})); // Board.english
const k83=later(()=>x242=>field(x242,24)); // Board.Words.untitled
const k84=later(()=>x243=>field(x243,25)); // Board.Words.notYours
const k85=later(()=>x244=>x245=>x246=>x247=>x248=>x249=>now(now(now(now(now(now(k141)(x244))(x250=>x251=>now(now(x246)(x250))(x251)))(x252=>x253=>x254=>now(now(now(x247)(x252))(x253))(x254)))(x255=>x256=>x257=>x258=>x259=>now(now(now(now(now(x248)(x255))(x256))(x257))(x258))(x259)))(x260=>x261=>now(now(x249)(x260))(x261)))(x245)); // Board.Command.casesOn
const k86=later(()=>x262=>x263=>x264=>x265=>x266=>now(now(now(now(now(k142)(x267=>null))(later(()=>now(now(k48)(x263))(x264))))(x266))(x265))(later(()=>now(now(k143)(x263))(x264)))); // dite
const k87=later(()=>a=>b=>decided(now(a)===now(b))); // String.decEq
const k88=later(()=>x268=>x269=>x270=>x271=>{const m=open(now(x271));switch(m.c){case 0:return now([x268,x269,x270].reduce((f,x)=>now(f)(x),r272));case 1:return now([x268,x269,x270].reduce((f,x)=>now(f)(x),r276));}return none();}); // Bool.rec
const k89=later(()=>_=>l=>p=>{for(l=now(l);l.c===1;l=now(l.f[1]))if(now(now(p)(l.f[0])).c===1)return bool(true);return bool(false);}); // List.any
const k90=later(()=>null); // Board.Lane
const k91=later(()=>x280=>({c:1,f:[later(()=>({c:0,f:["todo",later(()=>now(k144)(x280))]})),later(()=>({c:1,f:[later(()=>({c:0,f:["doing",later(()=>now(k145)(x280))]})),later(()=>({c:1,f:[later(()=>({c:0,f:["review",later(()=>now(k146)(x280))]})),later(()=>({c:1,f:[later(()=>({c:0,f:["done",later(()=>now(k147)(x280))]})),later(()=>({c:0,f:[]}))]}))]}))]}))]})); // Board.lanes
const k92=later(()=>x281=>field(x281,0)); // Board.Lane.key
const k93=later(()=>x282=>x283=>({c:0,f:[later(()=>now(now(k148)(x282))(x283)),later(()=>now(now(k149)(x282))(x283))]})); // Bool.decEq
const k94=later(()=>x284=>x285=>x286=>x287=>x288=>now(now(now(now(now(k125)(x284))(x289=>now(x285)(x289)))(x286))(later(()=>now(x288)(k126))))(x290=>now(x287)(x290))); // Option.isSome.match_1
const k95=later(()=>_=>p=>l=>{for(l=now(l);l.c===1;l=now(l.f[1]))if(now(now(p)(l.f[0])).c===1)return {c:1,f:[l.f[0]]};return {c:0,f:[]};}); // List.find?
const k96=later(()=>x291=>x292=>field(x292,0)); // Append.append
const k97=later(()=>_=>a=>b=>now(items(a).reduceRight((r,x)=>({c:1,f:[x,r]}),b))); // List.append
const k98=later(()=>_=>_=>f=>l=>now(list(items(l).map(x=>later(()=>now(f)(x)))))); // List.map
const k99=later(()=>x293=>x294=>(x295=>(x296=>(x297=>(x298=>(x299=>({c:0,f:[x295,later(()=>now(now(k150)(x293))(x294)),x296,x297,x298,x299]}))(later(()=>now(now(k151)(x293))(x294))))(later(()=>now(now(k152)(x293))(x294))))(later(()=>now(now(k153)(x293))(x294))))(later(()=>now(now(k154)(x293))(x294))))(later(()=>now(now(k155)(x293))(later(()=>now(now(k156)(x293))(x294)))))); // Std.LinearOrderPackage.ofLE
const k100=later(()=>x300=>x301=>now(x301)); // inferInstance
const k101=later(()=>null); // LE
const k102=later(()=>({c:0,f:[k157]})); // String.instLE
const k103=later(()=>x302=>x303=>now(now(now(k158)(x302))(x302))(later(()=>now(now(k159)(x302))(x303)))); // DecidableLE
const k104=later(()=>x304=>x305=>({c:0,f:[later(()=>now(k18)(later(()=>now(now(k48)(later(()=>now(now(now(now(k160)(k12))(k106))(x305))(x304))))(later(()=>now(now(k111)(x305))(x304)))))),later(()=>now(now(k161)(x304))(x305))]})); // String.decLE
const k105=later(()=>null); // LT
const k106=later(()=>({c:0,f:[x306=>x307=>now(now(now(now(k160)(k162))(k163))(later(()=>now(k164)(x306))))(later(()=>now(k164)(x307)))]})); // String.instLT
const k107=later(()=>null); // BEq
const k108=later(()=>x308=>x309=>({c:0,f:[x310=>x311=>now(now(k48)(later(()=>now(now(now(k14)(x308))(x310))(x311))))(later(()=>now(now(x309)(x310))(x311)))]})); // instBEqOfDecidableEq
const k109=later(()=>null); // String.instLinearOrderPackage._proof_1
const k110=later(()=>x312=>x313=>now(now(now(k158)(x312))(x312))(later(()=>now(now(k160)(x312))(x313)))); // DecidableLT
const k111=later(()=>x314=>x315=>now(now(k165)(later(()=>now(k164)(x314))))(later(()=>now(k164)(x315)))); // String.decidableLT
const k112=later(()=>null); // String.instLinearOrderPackage._proof_2
const k113=later(()=>null); // String.instLinearOrderPackage._proof_10
const k114=later(()=>null); // String.instLinearOrderPackage._proof_3
const k115=later(()=>null); // Ord
const k116=later(()=>({c:0,f:[k166]})); // String.instOrd
const k117=later(()=>null); // String.instLinearOrderPackage._proof_4
const k118=later(()=>null); // String.instLinearOrderPackage._proof_5
const k119=later(()=>null); // String.instLinearOrderPackage._proof_6
const k120=later(()=>null); // String.instLinearOrderPackage._proof_7
const k121=later(()=>x316=>x317=>x318=>({c:0,f:[x319=>x320=>now(now(now(now(now(k13)(x316))(later(()=>now(now(now(now(k159)(x316))(x317))(x319))(x320))))(later(()=>now(now(x318)(x319))(x320))))(x319))(x320)]})); // Min.leftLeaningOfLE
const k122=later(()=>x321=>x322=>x323=>({c:0,f:[x324=>x325=>now(now(now(now(now(k13)(x321))(later(()=>now(now(now(now(k159)(x321))(x322))(x325))(x324))))(later(()=>now(now(x323)(x325))(x324))))(x324))(x325)]})); // Max.leftLeaningOfLE
const k123=later(()=>null); // String.instLinearOrderPackage._proof_8
const k124=later(()=>null); // String.instLinearOrderPackage._proof_9
const k125=later(()=>x326=>x327=>x328=>x329=>x330=>now(now(now(now(now(k167)(x326))(x327))(x329))(x331=>now(x330)(x331)))(x328)); // Option.casesOn
const k126=later(()=>now(k168)); // Unit.unit
const k127=later(()=>x332=>null); // Not
const k128=later(()=>null); // instDecidableNot._proof_1
const k129=later(()=>x333=>x334=>x335=>x336=>now(now(now(now(now(k169)(x333))(x337=>now(k50)(x334)))(x336))(x338=>({c:1,f:[later(()=>now(x335)(x338))]})))(x339=>({c:0,f:[]}))); // Option.map
const k130=later(()=>x340=>field(x340,1)); // Board.Lane.label
const k131=later(()=>a=>b=>now(a)+now(b)); // String.append
const k132=later(()=>x341=>x342=>x343=>x344=>now(now(now(now(now(k167)(x341))(x345=>null))(x346=>now(x346)(later(()=>now(now(now(k170)(later(()=>now(now(k171)(later(()=>now(now(now(k172)(k173))(1n))(later(()=>now(k174)(1n))))))(later(()=>now(now(k175)(2n))(0n))))))(later(()=>now(now(now(k172)(k173))(1n))(later(()=>now(k174)(1n))))))(later(()=>({c:0,f:[]})))))))(x347=>x348=>now(x344)(x347)))(x343)); // Board.means._sparseCasesOn_3
const k133=later(()=>_=>l=>p=>{for(l=now(l);l.c===1;l=now(l.f[1]))if(now(now(p)(l.f[0])).c===0)return bool(false);return bool(true);}); // List.all
const k134=later(()=>x349=>x350=>x351=>x352=>({c:0,f:[later(()=>now(now(now(now(now(k86)(k17))(x349))(x351))(x353=>now(now(k48)(later(()=>now(x350)(x353))))(later(()=>now(x352)(x353)))))(x354=>now(k1))),later(()=>now(now(now(now(k176)(x349))(x350))(x351))(x352))]})); // forall_prop_decidable
const k135=later(()=>x355=>field(x355,6)); // Board.Words.in_
const k136=later(()=>x356=>x357=>x358=>now(now(now(now(now(k169)(x356))(x359=>now(x356)))(x357))(x360=>now(x360)))(x361=>now(x358))); // Option.getD
const k137=later(()=>x362=>field(x362,7)); // Board.Words.itsNotes
const k138=later(()=>x363=>field(x363,8)); // Board.Words.itsNumber
const k139=later(()=>x364=>x365=>now(now(now(now(k88)(x366=>now(k17)))(x365))(k1))(x364)); // Bool.or
const k140=later(()=>null); // instDecidableOr._proof_1
const k141=later(()=>x367=>x368=>x369=>x370=>x371=>x372=>{const m=open(now(x372));switch(m.c){case 0:return now([x367,x368,x369,x370,x371,m.f[0],m.f[1]].reduce((f,x)=>now(f)(x),r373));case 1:return now([x367,x368,x369,x370,x371,m.f[0],m.f[1],m.f[2]].reduce((f,x)=>now(f)(x),r381));case 2:return now([x367,x368,x369,x370,x371,m.f[0],m.f[1],m.f[2],m.f[3],m.f[4]].reduce((f,x)=>now(f)(x),r390));case 3:return now([x367,x368,x369,x370,x371,m.f[0],m.f[1]].reduce((f,x)=>now(f)(x),r401));}return none();}); // Board.Command.rec
const k142=later(()=>x409=>x410=>x411=>x412=>now(now(now(now(k88)(x409))(x411))(x412))(x410)); // Bool.casesOn
const k143=later(()=>null); // Decidable.reflects_decide
const k144=later(()=>x413=>field(x413,1)); // Board.Words.todo
const k145=later(()=>x414=>field(x414,2)); // Board.Words.doing
const k146=later(()=>x415=>field(x415,3)); // Board.Words.review
const k147=later(()=>x416=>field(x416,4)); // Board.Words.done
const k148=later(()=>x417=>x418=>now(now(now(now(k177)(x419=>now(k17)))(x418))(x420=>now(k18)(x417)))(x421=>now(x417))); // Bool.beq
const k149=later(()=>null); // Bool.decEq._proof_1
const k150=later(()=>null); // Std.LinearOrderPackage.ofLE._proof_3
const k151=later(()=>null); // Std.LinearOrderPackage.ofLE._proof_2
const k152=later(()=>null); // Std.LinearOrderPackage.ofLE._proof_1
const k153=later(()=>x422=>x423=>field(x423,3)); // Std.Packages.LinearOrderOfLEArgs.max
const k154=later(()=>x424=>x425=>field(x425,2)); // Std.Packages.LinearOrderOfLEArgs.min
const k155=later(()=>x426=>x427=>(x428=>(x429=>({c:0,f:[x428,x429,later(()=>now(now(k178)(x426))(x427)),later(()=>now(now(k179)(x426))(x427))]}))(later(()=>now(now(k180)(x426))(x427))))(later(()=>now(now(k181)(x426))(later(()=>now(now(k182)(x426))(x427)))))); // Std.LinearPreorderPackage.ofLE
const k156=later(()=>x430=>x431=>field(x431,0)); // Std.Packages.LinearOrderOfLEArgs.toLinearPreorderOfLEArgs
const k157=later(()=>x432=>x433=>now(k127)(later(()=>now(now(now(now(k160)(k12))(k106))(x433))(x432)))); // String.le
const k158=later(()=>x434=>x435=>x436=>null); // DecidableRel
const k159=later(()=>x437=>x438=>field(x438,0)); // LE.le
const k160=later(()=>x439=>x440=>field(x440,0)); // LT.lt
const k161=later(()=>null); // String.decLE._proof_1
const k162=later(()=>null); // ByteArray
const k163=later(()=>({c:0,f:[x441=>x442=>now(now(now(now(k160)(later(()=>now(k183)(k184))))(later(()=>now(now(k185)(k184))(k186))))(later(()=>now(k187)(x441))))(later(()=>now(k187)(x442)))]})); // ByteArray.instLT
const k164=later(()=>x443=>field(x443,0)); // String.toByteArray
const k165=later(()=>now(k188)); // ByteArray.instDecidableLT
const k166=later(()=>x444=>x445=>now(now(now(now(k189)(k162))(k190))(later(()=>now(k164)(x444))))(later(()=>now(k164)(x445)))); // String.compare
const k167=later(()=>x446=>x447=>x448=>x449=>x450=>{const m=open(now(x450));switch(m.c){case 0:return now([x446,x447,x448,x449].reduce((f,x)=>now(f)(x),r451));case 1:return now([x446,x447,x448,x449,m.f[0]].reduce((f,x)=>now(f)(x),r456));}return none();}); // Option.rec
const k168=later(()=>({c:0,f:[]})); // PUnit.unit
const k169=later(()=>x462=>x463=>x464=>x465=>x466=>now(now(now(now(now(k125)(x462))(x467=>now(x463)(x467)))(x464))(later(()=>now(x466)(k126))))(x468=>now(x465)(x468))); // Option.getD.match_1
const k170=later(()=>null); // Nat.ne_of_beq_eq_false
const k171=later(()=>a=>b=>((a,b)=>a&b)(now(a),now(b))); // Nat.land
const k172=later(()=>x469=>x470=>x471=>field(x471,0)); // OfNat.ofNat
const k173=later(()=>null); // Nat
const k174=later(()=>x472=>({c:0,f:[x472]})); // instOfNatNat
const k175=later(()=>a=>b=>((a,b)=>a>>b)(now(a),now(b))); // Nat.shiftRight
const k176=later(()=>null); // forall_prop_decidable._proof_1
const k177=later(()=>x473=>x474=>x475=>x476=>now(now(now(now(k142)(x477=>now(x473)(x477)))(x474))(later(()=>now(x475)(k126))))(later(()=>now(x476)(k126)))); // Bool.Internal.and.match_1
const k178=later(()=>null); // Std.LinearPreorderPackage.ofLE._proof_1
const k179=later(()=>null); // Std.Packages.LinearPreorderOfLEArgs.le_total
const k180=later(()=>x478=>x479=>field(x479,1)); // Std.Packages.LinearPreorderOfLEArgs.ord
const k181=later(()=>x480=>x481=>(x482=>(x483=>(x484=>(x485=>(x486=>({c:0,f:[x482,x483,x484,x485,x486,later(()=>now(now(k191)(x480))(x481)),later(()=>now(now(k192)(x480))(x481)),later(()=>now(now(k193)(x480))(x481))]}))(later(()=>now(now(k194)(x480))(x481))))(later(()=>now(now(k195)(x480))(x481))))(later(()=>now(now(k196)(x480))(x481))))(later(()=>now(now(k197)(x480))(x481))))(later(()=>now(now(k198)(x480))(x481)))); // Std.PreorderPackage.ofLE
const k182=later(()=>x487=>x488=>field(x488,0)); // Std.Packages.LinearPreorderOfLEArgs.toPreorderOfLEArgs
const k183=later(()=>null); // Array
const k184=later(()=>null); // UInt8
const k185=later(()=>x489=>x490=>({c:0,f:[x491=>x492=>now(now(now(now(k160)(later(()=>now(k26)(x489))))(later(()=>now(now(k199)(x489))(x490))))(later(()=>now(now(k200)(x489))(x491))))(later(()=>now(now(k200)(x489))(x492)))]})); // Array.instLT
const k186=later(()=>({c:0,f:[k201]})); // instLTUInt8
const k187=later(()=>x493=>field(x493,0)); // ByteArray.data
const k188=later(()=>x494=>x495=>now(now(now(now(k202)(later(()=>now(now(now(now(k160)(k162))(k163))(x494))(x495))))(later(()=>now(now(now(now(k160)(later(()=>now(k183)(k184))))(later(()=>now(now(k185)(k184))(k186))))(later(()=>now(k187)(x494))))(later(()=>now(k187)(x495))))))(later(()=>now(now(k203)(x494))(x495))))(later(()=>now(now(now(now(now(now(k204)(k184))(k205))(k186))(k206))(later(()=>now(k187)(x494))))(later(()=>now(k187)(x495)))))); // ByteArray.decidableLT
const k189=later(()=>x496=>x497=>field(x497,0)); // Ord.compare
const k190=later(()=>({c:0,f:[k207]})); // ByteArray.instOrd
const k191=later(()=>null); // Std.PreorderPackage.ofLE._proof_3
const k192=later(()=>x498=>x499=>field(x499,1)); // Std.Packages.PreorderOfLEArgs.decidableLE
const k193=later(()=>x500=>x501=>field(x501,5)); // Std.Packages.PreorderOfLEArgs.decidableLT
const k194=later(()=>null); // Std.PreorderPackage.ofLE._proof_2
const k195=later(()=>null); // Std.PreorderPackage.ofLE._proof_1
const k196=later(()=>x502=>x503=>field(x503,3)); // Std.Packages.PreorderOfLEArgs.beq
const k197=later(()=>x504=>x505=>field(x505,2)); // Std.Packages.PreorderOfLEArgs.lt
const k198=later(()=>x506=>x507=>field(x507,0)); // Std.Packages.PreorderOfLEArgs.le
const k199=later(()=>x508=>x509=>({c:0,f:[later(()=>now(now(k208)(x508))(x509))]})); // List.instLT
const k200=later(()=>x510=>x511=>field(x511,0)); // Array.toList
const k201=later(()=>x512=>x513=>now(now(now(now(k160)(later(()=>now(k209)(later(()=>now(now(now(k172)(k173))(8n))(later(()=>now(k174)(8n))))))))(later(()=>now(k210)(later(()=>now(now(now(k172)(k173))(8n))(later(()=>now(k174)(8n))))))))(later(()=>now(k211)(x512))))(later(()=>now(k211)(x513)))); // UInt8.lt
const k202=later(()=>x514=>x515=>x516=>x517=>now(now(now(now(k212)(x515))(x514))(x517))(x516)); // decidable_of_iff
const k203=later(()=>null); // ByteArray.data_lt_data
const k204=later(()=>x518=>x519=>x520=>x521=>x522=>x523=>now(now(now(now(k202)(later(()=>now(now(now(now(k160)(later(()=>now(k183)(x518))))(later(()=>now(now(k185)(x518))(x520))))(x522))(x523))))(later(()=>now(now(now(k14)(k17))(later(()=>now(now(now(now(now(k213)(x518))(later(()=>now(now(k108)(x518))(x519))))(x522))(x523))(x524=>x525=>now(now(k48)(later(()=>now(now(now(now(k160)(x518))(x520))(x524))(x525))))(later(()=>now(now(x521)(x524))(x525)))))))(k1))))(later(()=>now(now(now(now(now(now(k214)(x518))(x519))(x520))(x521))(x522))(x523))))(later(()=>now(now(k20)(later(()=>now(now(now(now(now(k213)(x518))(later(()=>now(now(k108)(x518))(x519))))(x522))(x523))(x526=>x527=>now(now(k48)(later(()=>now(now(now(now(k160)(x518))(x520))(x526))(x527))))(later(()=>now(now(x521)(x526))(x527)))))))(k1)))); // Array.instDecidableLTOfDecidableEq
const k205=later(()=>now(k215)); // instDecidableEqUInt8
const k206=later(()=>x528=>x529=>({c:0,f:[later(()=>now(now(k216)(later(()=>now(k217)(later(()=>now(now(k218)(later(()=>now(now(now(k172)(k173))(8n))(later(()=>now(k174)(8n))))))(later(()=>now(k211)(x528))))))))(later(()=>now(now(k218)(later(()=>now(now(now(k172)(k173))(8n))(later(()=>now(k174)(8n))))))(later(()=>now(k211)(x529)))))),later(()=>now(now(k219)(x528))(x529))]})); // UInt8.decLt
const k207=later(()=>x530=>x531=>now(now(now(now(k189)(later(()=>now(k183)(k184))))(later(()=>now(now(k220)(k184))(k221))))(later(()=>now(k187)(x530))))(later(()=>now(k187)(x531)))); // ByteArray.compare
const k208=later(()=>x532=>x533=>now(now(k222)(x532))(x534=>x535=>now(now(now(now(k160)(x532))(x533))(x534))(x535))); // List.lt
const k209=later(()=>null); // BitVec
const k210=later(()=>x536=>({c:0,f:[x537=>x538=>now(now(now(now(k160)(k173))(k223))(later(()=>now(now(k218)(x536))(x537))))(later(()=>now(now(k218)(x536))(x538)))]})); // instLTBitVec
const k211=later(()=>x539=>field(x539,0)); // UInt8.toBitVec
const k212=later(()=>x540=>x541=>x542=>x543=>({c:0,f:[later(()=>now(now(k48)(x540))(x542)),later(()=>now(now(now(now(k224)(x540))(x541))(x542))(x543))]})); // decidable_of_decidable_of_iff
const k213=later(()=>x544=>x545=>x546=>x547=>x548=>now(now(now(now(now(now(k225)(x544))(x545))(x546))(x547))(x548))(later(()=>now(now(now(k172)(k173))(0n))(later(()=>now(k174)(0n)))))); // Array.lex
const k214=later(()=>null); // Array.instDecidableLTOfDecidableEq._proof_1
const k215=later(()=>x549=>x550=>({c:0,f:[later(()=>now(now(k48)(later(()=>now(now(now(k14)(later(()=>now(k209)(later(()=>now(now(now(k172)(k173))(8n))(later(()=>now(k174)(8n))))))))(later(()=>now(k211)(x549))))(later(()=>now(k211)(x550))))))(later(()=>now(now(now(k226)(later(()=>now(now(now(k172)(k173))(8n))(later(()=>now(k174)(8n))))))(later(()=>now(k211)(x549))))(later(()=>now(k211)(x550)))))),later(()=>now(now(k227)(x549))(x550))]})); // UInt8.decEq
const k216=later(()=>a=>b=>((a,b)=>bool(a<=b))(now(a),now(b))); // Nat.ble
const k217=later(()=>n=>now(n)+1n); // Nat.succ
const k218=later(()=>x551=>x552=>now(now(k228)(later(()=>now(now(now(now(now(now(k229)(k173))(k173))(k173))(later(()=>now(now(now(k230)(k173))(k173))(later(()=>now(now(k231)(k173))(k232))))))(later(()=>now(now(now(k172)(k173))(2n))(later(()=>now(k174)(2n))))))(x551))))(later(()=>now(now(k233)(x551))(x552)))); // BitVec.toNat
const k219=later(()=>null); // UInt8.decLt._proof_1
const k220=later(()=>x553=>x554=>({c:0,f:[later(()=>now(now(k234)(x553))(later(()=>now(now(k189)(x553))(x554))))]})); // Array.instOrd
const k221=later(()=>({c:0,f:[x555=>x556=>now(now(now(now(now(now(k235)(k184))(x555))(x556))(k186))(later(()=>now(now(k206)(x555))(x556))))(k205)]})); // UInt8.instOrd
const k222=later(()=>null); // List.Lex
const k223=later(()=>({c:0,f:[k236]})); // instLTNat
const k224=later(()=>null); // decidable_of_decidable_of_iff._proof_1
const k225=later(()=>x557=>x558=>x559=>x560=>x561=>now(now(now(now(k237)(k173))(x562=>now(k17)))(x563=>now(now(now(now(now(now(k238)(k173))(k173))(k173))(later(()=>now(now(k239)(k173))(k240))))(later(()=>now(now(k241)(x557))(x559))))(x563)))(x564=>x565=>now(now(now(now(now(k86)(k17))(later(()=>now(now(now(now(k159)(k173))(k242))(later(()=>now(now(k241)(x557))(x559))))(x564))))(later(()=>now(now(k243)(later(()=>now(now(k241)(x557))(x559))))(x564))))(x566=>now(now(k48)(later(()=>now(now(now(now(k160)(k173))(k223))(x564))(later(()=>now(now(k241)(x557))(x560))))))(later(()=>now(now(k244)(x564))(later(()=>now(now(k241)(x557))(x560)))))))(x567=>now(now(now(now(now(k86)(k17))(later(()=>now(now(now(now(k159)(k173))(k242))(later(()=>now(now(k241)(x557))(x560))))(x564))))(later(()=>now(now(k243)(later(()=>now(now(k241)(x557))(x560))))(x564))))(x568=>now(k2)))(x569=>now(now(now(now(now(k86)(k17))(later(()=>now(now(now(k14)(k17))(later(()=>now(now(x561)(later(()=>now(now(now(now(now(now(now(now(k245)(later(()=>now(k183)(x557))))(k173))(x557))(x570=>x571=>now(now(now(now(k160)(k173))(k223))(x571))(later(()=>now(now(k241)(x557))(x570)))))(later(()=>now(k246)(x557))))(x559))(x564))(later(()=>now(now(now(now(now(k247)(x557))(x559))(x560))(x564))(x567))))))(later(()=>now(now(now(now(now(now(now(now(k245)(later(()=>now(k183)(x557))))(k173))(x557))(x572=>x573=>now(now(now(now(k160)(k173))(k223))(x573))(later(()=>now(now(k241)(x557))(x572)))))(later(()=>now(k246)(x557))))(x560))(x564))(later(()=>now(now(now(now(now(k248)(x557))(x559))(x560))(x564))(x569))))))))(k1))))(later(()=>now(now(k20)(later(()=>now(now(x561)(later(()=>now(now(now(now(now(now(now(now(k245)(later(()=>now(k183)(x557))))(k173))(x557))(x574=>x575=>now(now(now(now(k160)(k173))(k223))(x575))(later(()=>now(now(k241)(x557))(x574)))))(later(()=>now(k246)(x557))))(x559))(x564))(later(()=>now(now(now(now(now(k247)(x557))(x559))(x560))(x564))(x567))))))(later(()=>now(now(now(now(now(now(now(now(k245)(later(()=>now(k183)(x557))))(k173))(x557))(x576=>x577=>now(now(now(now(k160)(k173))(k223))(x577))(later(()=>now(now(k241)(x557))(x576)))))(later(()=>now(k246)(x557))))(x560))(x564))(later(()=>now(now(now(now(now(k248)(x557))(x559))(x560))(x564))(x569))))))))(k1))))(x578=>now(k1)))(x579=>now(now(now(now(now(k86)(k17))(later(()=>now(now(now(k14)(k17))(later(()=>now(now(now(now(k32)(x557))(x558))(later(()=>now(now(now(now(now(now(now(now(k245)(later(()=>now(k183)(x557))))(k173))(x557))(x580=>x581=>now(now(now(now(k160)(k173))(k223))(x581))(later(()=>now(now(k241)(x557))(x580)))))(later(()=>now(k246)(x557))))(x559))(x564))(later(()=>now(now(now(now(now(k247)(x557))(x559))(x560))(x564))(x567))))))(later(()=>now(now(now(now(now(now(now(now(k245)(later(()=>now(k183)(x557))))(k173))(x557))(x582=>x583=>now(now(now(now(k160)(k173))(k223))(x583))(later(()=>now(now(k241)(x557))(x582)))))(later(()=>now(k246)(x557))))(x560))(x564))(later(()=>now(now(now(now(now(k248)(x557))(x559))(x560))(x564))(x569))))))))(k1))))(later(()=>now(now(k20)(later(()=>now(now(now(now(k32)(x557))(x558))(later(()=>now(now(now(now(now(now(now(now(k245)(later(()=>now(k183)(x557))))(k173))(x557))(x584=>x585=>now(now(now(now(k160)(k173))(k223))(x585))(later(()=>now(now(k241)(x557))(x584)))))(later(()=>now(k246)(x557))))(x559))(x564))(later(()=>now(now(now(now(now(k247)(x557))(x559))(x560))(x564))(x567))))))(later(()=>now(now(now(now(now(now(now(now(k245)(later(()=>now(k183)(x557))))(k173))(x557))(x586=>x587=>now(now(now(now(k160)(k173))(k223))(x587))(later(()=>now(now(k241)(x557))(x586)))))(later(()=>now(k246)(x557))))(x560))(x564))(later(()=>now(now(now(now(now(k248)(x557))(x559))(x560))(x564))(x569))))))))(k1))))(x588=>now(now(x565)(later(()=>now(now(now(now(now(now(k249)(k173))(k173))(k173))(later(()=>now(now(k250)(k173))(k251))))(x564))(later(()=>now(now(now(k172)(k173))(1n))(later(()=>now(k174)(1n))))))))(later(()=>now(now(now(now(now(k252)(x557))(x559))(x560))(x564))(x567)))))(x589=>now(k2))))))); // Array.lex.go
const k226=later(()=>x590=>now(k253)(x590)); // instDecidableEqBitVec
const k227=later(()=>null); // UInt8.decEq._proof_1
const k228=later(()=>x591=>x592=>field(x592,0)); // Fin.val
const k229=later(()=>x593=>x594=>x595=>x596=>field(x596,0)); // HPow.hPow
const k230=later(()=>x597=>x598=>x599=>({c:0,f:[x600=>x601=>now(now(now(now(now(k254)(x597))(x598))(x599))(x600))(x601)]})); // instHPow
const k231=later(()=>x602=>x603=>({c:0,f:[x604=>x605=>now(now(now(now(k255)(x602))(x603))(x604))(x605)]})); // instPowNat
const k232=later(()=>({c:0,f:[k256]})); // instNatPowNat
const k233=later(()=>x606=>x607=>field(x607,0)); // BitVec.toFin
const k234=later(()=>x608=>x609=>x610=>x611=>now(now(now(now(now(k257)(x608))(x609))(x610))(x611))(later(()=>now(now(now(k172)(k173))(0n))(later(()=>now(k174)(0n)))))); // Array.compareLex
const k235=later(()=>x612=>x613=>x614=>x615=>x616=>x617=>now(now(now(now(now(k13)(k258))(later(()=>now(now(now(now(k160)(x612))(x615))(x613))(x614))))(x616))(k259))(later(()=>now(now(now(now(now(k13)(k258))(later(()=>now(now(now(k14)(x612))(x613))(x614))))(later(()=>now(now(x617)(x613))(x614))))(k260))(k261)))); // compareOfLessAndEq
const k236=later(()=>x618=>x619=>now(now(k262)(later(()=>now(k217)(x618))))(x619)); // Nat.lt
const k237=later(()=>x620=>x621=>x622=>x623=>x624=>now(now(now(now(now(now(now(k263)(x620))(x621))(x622))(x623))(later(()=>now(k264)(later(()=>now(now(now(now(now(now(k249)(k173))(k173))(k173))(later(()=>now(now(k250)(k173))(k251))))(later(()=>now(x622)(x624))))(later(()=>now(now(now(k172)(k173))(1n))(later(()=>now(k174)(1n))))))))))(x624))(later(()=>now(now(now(k265)(x620))(x622))(x624)))); // WellFounded.Nat.fix
const k238=later(()=>x625=>x626=>x627=>x628=>field(x628,0)); // HSub.hSub
const k239=later(()=>x629=>x630=>({c:0,f:[x631=>x632=>now(now(now(now(k266)(x629))(x630))(x631))(x632)]})); // instHSub
const k240=later(()=>({c:0,f:[k267]})); // instSubNat
const k241=later(()=>x633=>x634=>now(now(k268)(x633))(later(()=>now(now(k200)(x633))(x634)))); // Array.size
const k242=later(()=>({c:0,f:[k262]})); // instLENat
const k243=later(()=>a=>b=>((a,b)=>decided(a<=b))(now(a),now(b))); // Nat.decLe
const k244=later(()=>a=>b=>((a,b)=>decided(a<b))(now(a),now(b))); // Nat.decLt
const k245=later(()=>x635=>x636=>x637=>x638=>x639=>field(x639,0)); // GetElem.getElem
const k246=later(()=>x640=>({c:0,f:[x641=>x642=>x643=>now(now(now(now(k269)(x640))(x641))(x642))(x643)]})); // Array.instGetElemNatLtSize
const k247=later(()=>null); // Array.lex._proof_2
const k248=later(()=>null); // Array.lex._proof_4
const k249=later(()=>x644=>x645=>x646=>x647=>field(x647,0)); // HAdd.hAdd
const k250=later(()=>x648=>x649=>({c:0,f:[x650=>x651=>now(now(now(now(k270)(x648))(x649))(x650))(x651)]})); // instHAdd
const k251=later(()=>({c:0,f:[k271]})); // instAddNat
const k252=later(()=>null); // Array.lex.go._proof_1
const k253=later(()=>x652=>x653=>x654=>({c:0,f:[later(()=>now(now(k48)(later(()=>now(now(now(k14)(later(()=>now(k272)(later(()=>now(now(now(now(now(now(k229)(k173))(k173))(k173))(later(()=>now(now(now(k230)(k173))(k173))(later(()=>now(now(k231)(k173))(k232))))))(later(()=>now(now(now(k172)(k173))(2n))(later(()=>now(k174)(2n))))))(x652))))))(later(()=>now(now(k233)(x652))(x653))))(later(()=>now(now(k233)(x652))(x654))))))(later(()=>now(now(now(k273)(later(()=>now(now(now(now(now(now(k229)(k173))(k173))(k173))(later(()=>now(now(now(k230)(k173))(k173))(later(()=>now(now(k231)(k173))(k232))))))(later(()=>now(now(now(k172)(k173))(2n))(later(()=>now(k174)(2n))))))(x652))))(later(()=>now(now(k233)(x652))(x653))))(later(()=>now(now(k233)(x652))(x654)))))),later(()=>now(now(now(k274)(x652))(x653))(x654))]})); // BitVec.decEq
const k254=later(()=>x655=>x656=>x657=>field(x657,0)); // Pow.pow
const k255=later(()=>x658=>x659=>field(x659,0)); // NatPow.pow
const k256=later(()=>a=>b=>((a,b)=>a**b)(now(a),now(b))); // Nat.pow
const k257=later(()=>x660=>x661=>x662=>x663=>now(now(now(now(k237)(k173))(x664=>now(k258)))(x665=>now(now(now(now(now(now(k238)(k173))(k173))(k173))(later(()=>now(now(k239)(k173))(k240))))(later(()=>now(now(k241)(x660))(x662))))(x665)))(x666=>x667=>now(now(now(now(now(k86)(k258))(later(()=>now(now(now(now(k159)(k173))(k242))(later(()=>now(now(k241)(x660))(x662))))(x666))))(later(()=>now(now(k243)(later(()=>now(now(k241)(x660))(x662))))(x666))))(x668=>now(now(now(now(now(k86)(k258))(later(()=>now(now(now(now(k159)(k173))(k242))(later(()=>now(now(k241)(x660))(x663))))(x666))))(later(()=>now(now(k243)(later(()=>now(now(k241)(x660))(x663))))(x666))))(x669=>now(k260)))(x670=>now(k259))))(x671=>now(now(now(now(now(k86)(k258))(later(()=>now(now(now(now(k159)(k173))(k242))(later(()=>now(now(k241)(x660))(x663))))(x666))))(later(()=>now(now(k243)(later(()=>now(now(k241)(x660))(x663))))(x666))))(x672=>now(k261)))(x673=>now(now(now(now(now(k275)(x674=>now(k258)))(later(()=>now(now(x661)(later(()=>now(now(now(now(now(now(now(now(k245)(later(()=>now(k183)(x660))))(k173))(x660))(x675=>x676=>now(now(now(now(k160)(k173))(k223))(x676))(later(()=>now(now(k241)(x660))(x675)))))(later(()=>now(k246)(x660))))(x662))(x666))(later(()=>now(now(now(now(now(k276)(x660))(x662))(x663))(x666))(x671))))))(later(()=>now(now(now(now(now(now(now(now(k245)(later(()=>now(k183)(x660))))(k173))(x660))(x677=>x678=>now(now(now(now(k160)(k173))(k223))(x678))(later(()=>now(now(k241)(x660))(x677)))))(later(()=>now(k246)(x660))))(x663))(x666))(later(()=>now(now(now(now(now(k277)(x660))(x662))(x663))(x666))(x673))))))))(x679=>now(k259)))(x680=>now(now(x667)(later(()=>now(now(now(now(now(now(k249)(k173))(k173))(k173))(later(()=>now(now(k250)(k173))(k251))))(x666))(later(()=>now(now(now(k172)(k173))(1n))(later(()=>now(k174)(1n))))))))(later(()=>now(now(now(now(now(k278)(x660))(x662))(x663))(x666))(x671)))))(x681=>now(k261)))))); // Array.compareLex.go
const k258=later(()=>null); // Ordering
const k259=later(()=>({c:0,f:[]})); // Ordering.lt
const k260=later(()=>({c:1,f:[]})); // Ordering.eq
const k261=later(()=>({c:2,f:[]})); // Ordering.gt
const k262=later(()=>null); // Nat.le
const k263=later(()=>x682=>x683=>x684=>x685=>x686=>now(now(now(now(k279)(x687=>null))(x688=>x689=>now(now(k280)(later(()=>now(x683)(x688))))(later(()=>now(now(now(now(k281)(x682))(x684))(x688))(x689)))))(x690=>x691=>x692=>x693=>now(now(x685)(x692))(x694=>x695=>now(now(x691)(x694))(later(()=>now(now(now(now(now(now(now(k282)(x682))(x684))(x690))(x692))(x693))(x694))(x695))))))(x686)); // WellFounded.Nat.fix.go
const k264=later(()=>x696=>now(now(now(now(now(k13)(k173))(later(()=>now(now(now(k14)(k17))(later(()=>now(now(k283)(x696))(x696))))(k1))))(later(()=>now(now(k20)(later(()=>now(now(k283)(x696))(x696))))(k1))))(x696))(x696)); // WellFounded.Nat.eager
const k265=later(()=>null); // WellFounded.Nat.fix._proof_2
const k266=later(()=>x697=>x698=>field(x698,0)); // Sub.sub
const k267=later(()=>a=>b=>((a,b)=>a<b?0n:a-b)(now(a),now(b))); // Nat.sub
const k268=later(()=>_=>l=>BigInt(items(l).length)); // List.length
const k269=later(()=>x699=>x700=>x701=>x702=>now(now(now(k284)(x699))(later(()=>now(now(k200)(x699))(x700))))(later(()=>({c:0,f:[x701,x702]})))); // Array.getInternal
const k270=later(()=>x703=>x704=>field(x704,0)); // Add.add
const k271=later(()=>a=>b=>((a,b)=>a+b)(now(a),now(b))); // Nat.add
const k272=later(()=>null); // Fin
const k273=later(()=>x705=>x706=>x707=>({c:0,f:[later(()=>now(now(k48)(later(()=>now(now(now(k14)(k173))(later(()=>now(now(k228)(x705))(x706))))(later(()=>now(now(k228)(x705))(x707))))))(later(()=>now(now(k285)(later(()=>now(now(k228)(x705))(x706))))(later(()=>now(now(k228)(x705))(x707)))))),later(()=>now(now(now(k286)(x705))(x706))(x707))]})); // instDecidableEqFin
const k274=later(()=>null); // BitVec.decEq._proof_1
const k275=later(()=>x708=>x709=>x710=>x711=>x712=>now(now(now(now(now(k287)(x713=>now(x708)(x713)))(x709))(later(()=>now(x710)(k126))))(later(()=>now(x711)(k126))))(later(()=>now(x712)(k126)))); // Array.compareLex.match_1
const k276=later(()=>null); // Array.compareLex._proof_4
const k277=later(()=>null); // Array.compareLex._proof_6
const k278=later(()=>null); // Array.compareLex.go._proof_1
const k279=later(()=>x714=>x715=>x716=>x717=>{const m=open(now(x717));switch(m.c){case 0:return now([x714,x715,x716].reduce((f,x)=>now(f)(x),r718));case 1:return now([x714,x715,x716,m.f[0]].reduce((f,x)=>now(f)(x),r722));}return none();}); // Nat.rec
const k280=later(()=>x727=>x728=>now(now(k288)(x729=>now(x727)))(x728)); // False.elim
const k281=later(()=>null); // WellFounded.Nat.fix.go._proof_1
const k282=later(()=>null); // WellFounded.Nat.fix._proof_1
const k283=later(()=>a=>b=>((a,b)=>bool(a===b))(now(a),now(b))); // Nat.beq
const k284=later(()=>x730=>x731=>x732=>now(now(now(now(now(k289)(x730))(x733=>null))(x731))(later(()=>now(k290)(x730))))(x732)); // List.get
const k285=later(()=>now(k291)); // instDecidableEqNat
const k286=later(()=>null); // instDecidableEqFin._proof_1
const k287=later(()=>x734=>x735=>x736=>x737=>x738=>now(now(now(now(now(k292)(x734))(x736))(x737))(x738))(x735)); // Ordering.casesOn
const k288=later(()=>x739=>x740=>none()); // False.rec
const k289=later(()=>x741=>x742=>x743=>x744=>field(later(()=>now(now(now(now(k293)(x741))(x742))(x743))(x744)),0)); // List.brecOn
const k290=later(()=>x745=>x746=>x747=>x748=>now(now(now(now(now(now(now(k294)(x745))(x749=>x750=>null))(x746))(x748))(x751=>x752=>x753=>x754=>now(x751)))(x755=>x756=>x757=>x758=>x759=>field(x759,0)(later(()=>({c:0,f:[x757,later(()=>now(now(now(k295)(later(()=>now(k217)(x757))))(later(()=>now(now(k268)(x745))(x756))))(x758))]})))))(x747)); // List.get._f
const k291=later(()=>a=>b=>((a,b)=>decided(a===b))(now(a),now(b))); // Nat.decEq
const k292=later(()=>x760=>x761=>x762=>x763=>x764=>{const m=open(now(x764));switch(m.c){case 0:return now([x760,x761,x762,x763].reduce((f,x)=>now(f)(x),r765));case 1:return now([x760,x761,x762,x763].reduce((f,x)=>now(f)(x),r770));case 2:return now([x760,x761,x762,x763].reduce((f,x)=>now(f)(x),r775));}return none();}); // Ordering.rec
const k293=later(()=>x780=>x781=>x782=>x783=>now(now(now(now(now(k296)(x780))(x784=>now(now(k297)(later(()=>now(x781)(x784))))(later(()=>now(now(now(k298)(x780))(x781))(x784)))))(later(()=>({c:0,f:[later(()=>now(now(x783)(later(()=>({c:0,f:[]}))))(k168)),k168]}))))(x785=>x786=>x787=>({c:0,f:[later(()=>now(now(x783)(later(()=>({c:1,f:[x785,x786]}))))(x787)),x787]})))(x782)); // List.brecOn.go
const k294=later(()=>x788=>x789=>x790=>x791=>x792=>x793=>now(now(now(now(now(now(k299)(x788))(x794=>null))(x790))(x795=>now(now(k280)(later(()=>now(now(x789)(later(()=>({c:0,f:[]}))))(x795))))(later(()=>now(now(now(now(k300)(later(()=>now(now(k268)(x788))(later(()=>({c:0,f:[]}))))))(x796=>now(k301)))(x795))(x797=>x798=>now(now(now(now(now(now(now(now(k302)(later(()=>now(k217)(x797))))(x799=>x800=>null))(later(()=>now(now(k268)(x788))(later(()=>({c:0,f:[]}))))))(x798))(x801=>now(now(k280)(null))(later(()=>now(now(now(now(now(k303)(k173))(k304))(0n))(later(()=>now(k217)(x797))))(x801)))))(x802=>x803=>x804=>now(now(k280)(null))(later(()=>now(now(now(now(now(k303)(k173))(k304))(0n))(later(()=>now(k217)(x802))))(x804)))))(later(()=>({c:0,f:[]}))))(later(()=>({c:0,f:[]}))))))))(x805=>x806=>x807=>now(now(now(now(k300)(later(()=>now(now(k268)(x788))(later(()=>({c:1,f:[x805,x806]}))))))(x808=>now(now(x789)(later(()=>({c:1,f:[x805,x806]}))))(x808)))(x807))(x809=>x810=>now(now(now(now(now(k305)(x811=>null))(x809))(x812=>now(now(now(x792)(x805))(x806))(x812)))(x813=>x814=>now(now(now(now(x793)(x805))(x806))(x813))(x814)))(x810))))(x791)); // List.get.match_1
const k295=later(()=>null); // Nat.le_of_succ_le_succ
const k296=later(()=>x815=>x816=>x817=>x818=>x819=>{const m=open(now(x819));switch(m.c){case 0:return now([x815,x816,x817,x818].reduce((f,x)=>now(f)(x),r820));case 1:return now([x815,x816,x817,x818,m.f[0],m.f[1]].reduce((f,x)=>now(f)(x),r825));}return none();}); // List.rec
const k297=later(()=>null); // PProd
const k298=later(()=>x832=>x833=>x834=>now(now(now(now(now(k296)(x832))(x835=>null))(k306))(x836=>x837=>x838=>now(now(k297)(later(()=>now(x833)(x837))))(x838)))(x834)); // List.below
const k299=later(()=>x839=>x840=>x841=>x842=>x843=>now(now(now(now(now(k296)(x839))(x840))(x842))(x844=>x845=>x846=>now(now(x843)(x844))(x845)))(x841)); // List.casesOn
const k300=later(()=>x847=>x848=>x849=>x850=>now(now(now(now(k307)(x847))(x848))(x851=>x852=>now(now(x850)(x851))(x852)))(x849)); // Fin.casesOn
const k301=later(()=>null); // False
const k302=later(()=>x853=>x854=>x855=>x856=>x857=>x858=>now(now(now(now(now(now(k308)(x853))(x854))(x857))(x859=>x860=>x861=>now(now(x858)(x859))(x860)))(x855))(x856)); // Nat.le.casesOn
const k303=later(()=>null); // noConfusion_of_Nat
const k304=later(()=>x862=>now(now(now(now(k305)(x863=>now(k173)))(x862))(0n))(x864=>1n)); // Nat.ctorIdx
const k305=later(()=>x865=>x866=>x867=>x868=>now(now(now(now(k279)(x865))(x867))(x869=>x870=>now(x868)(x869)))(x866)); // Nat.casesOn
const k306=later(()=>null); // PUnit
const k307=later(()=>x871=>x872=>x873=>x874=>{const m=open(now(x874));switch(m.c){case 0:return now([x871,x872,x873,m.f[0],m.f[1]].reduce((f,x)=>now(f)(x),r875));}return none();}); // Fin.rec
const k308=later(()=>x881=>x882=>x883=>x884=>x885=>x886=>none()); // Nat.le.rec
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
