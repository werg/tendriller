// @ts-nocheck Made of the app (ui page Stars). Its log runs it.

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
const forms = {"Ui.Rules":[["mk",3]],"Ui.Tx":[["mk",4]],"Except":[["error",1],["ok",1]]}, kinds = {"Stars.State":{"fields":[["given",{"list":{"kind":"Stars.Given"}}]]},"Stars.Given":{"fields":[["who","text"],["stars","nat"]]},"Stars.Command":{"fields":[["stars","nat"]]}}, plainForms = {"state":{"kind":"Stars.State"},"command":{"kind":"Stars.Command"}};
const bool = b => now(b ? k1 : k2), decided = b => ({ c: 0, f: [bool(b), null] });
const r63=later(()=>x64=>x65=>x66=>now(x65));
const r67=later(()=>x68=>x69=>x70=>now(x70));
const k0=later(()=>({c:0,f:[later(()=>({c:0,f:[k3,k4]})),later(()=>({c:0,f:[later(()=>({c:0,f:[]}))]})),x0=>x1=>x2=>now(now(now(now(now(k5)(later(()=>now(now(k6)(k7))(k3))))(later(()=>now(now(k8)(later(()=>now(now(now(now(k9)(k10))(k11))(later(()=>now(now(now(k12)(k10))(1n))(later(()=>now(k13)(1n))))))(later(()=>now(k14)(x2))))))(later(()=>now(now(now(now(k9)(k10))(k11))(later(()=>now(k14)(x2))))(later(()=>now(now(now(k12)(k10))(5n))(later(()=>now(k13)(5n))))))))))(later(()=>now(now(now(now(k15)(later(()=>now(now(now(now(k9)(k10))(k11))(later(()=>now(now(now(k12)(k10))(1n))(later(()=>now(k13)(1n))))))(later(()=>now(k14)(x2))))))(later(()=>now(now(now(now(k9)(k10))(k11))(later(()=>now(k14)(x2))))(later(()=>now(now(now(k12)(k10))(5n))(later(()=>now(k13)(5n))))))))(later(()=>now(now(k16)(later(()=>now(now(now(k12)(k10))(1n))(later(()=>now(k13)(1n))))))(later(()=>now(k14)(x2))))))(later(()=>now(now(k16)(later(()=>now(k14)(x2))))(later(()=>now(now(now(k12)(k10))(5n))(later(()=>now(k13)(5n))))))))))(later(()=>({c:1,f:[later(()=>({c:0,f:[later(()=>now(now(now(now(now(now(k17)(later(()=>now(k18)(k19))))(later(()=>now(k18)(k19))))(later(()=>now(k18)(k19))))(later(()=>now(now(k20)(later(()=>now(k18)(k19))))(later(()=>now(k21)(k19))))))(later(()=>now(now(now(k22)(k19))(x3=>now(now(k23)(later(()=>now(now(now(k24)(k7))(later(()=>now(k25)(x3))))(later(()=>now(k26)(x1))))))(later(()=>now(now(k27)(later(()=>now(now(now(k28)(k7))(later(()=>now(k25)(x3))))(later(()=>now(k26)(x1))))))(later(()=>now(now(k29)(later(()=>now(k25)(x3))))(later(()=>now(k26)(x1)))))))))(later(()=>now(k30)(x0))))))(later(()=>({c:1,f:[later(()=>({c:0,f:[later(()=>now(k26)(x1)),later(()=>now(k14)(x2))]})),later(()=>({c:0,f:[]}))]}))))]}))]}))))(later(()=>({c:0,f:["Give one to five stars"]})))]})); // Stars.rules
const k1=later(()=>({c:1,f:[]})); // Bool.true
const k2=later(()=>({c:0,f:[]})); // Bool.false
const k3=later(()=>null); // Stars.State
const k4=later(()=>null); // Stars.Command
const k5=later(()=>x4=>x5=>x6=>x7=>x8=>now(now(now(now(now(k31)(x4))(x5))(x6))(x9=>now(x7)))(x10=>now(x8))); // ite
const k6=later(()=>null); // Except
const k7=later(()=>null); // String
const k8=later(()=>null); // And
const k9=later(()=>x11=>x12=>field(x12,0)); // LE.le
const k10=later(()=>null); // Nat
const k11=later(()=>({c:0,f:[k32]})); // instLENat
const k12=later(()=>x13=>x14=>x15=>field(x15,0)); // OfNat.ofNat
const k13=later(()=>x16=>({c:0,f:[x16]})); // instOfNatNat
const k14=later(()=>x17=>field(x17,0)); // Stars.Command.stars
const k15=later(()=>x18=>x19=>x20=>x21=>({c:0,f:[later(()=>now(now(k33)(later(()=>now(now(k23)(x18))(x20))))(later(()=>now(now(k23)(x19))(x21)))),later(()=>now(now(now(now(k34)(x18))(x19))(x20))(x21))]})); // instDecidableAnd
const k16=later(()=>a=>b=>((a,b)=>decided(a<=b))(now(a),now(b))); // Nat.decLe
const k17=later(()=>x22=>x23=>x24=>x25=>field(x25,0)); // HAppend.hAppend
const k18=later(()=>null); // List
const k19=later(()=>null); // Stars.Given
const k20=later(()=>x26=>x27=>({c:0,f:[x28=>x29=>now(now(now(now(k35)(x26))(x27))(x28))(x29)]})); // instHAppendOfAppend
const k21=later(()=>x30=>({c:0,f:[later(()=>now(k36)(x30))]})); // List.instAppend
const k22=later(()=>_=>p=>l=>now(list(items(l).filter(x=>now(now(p)(x)).c===1)))); // List.filter
const k23=later(()=>x31=>x32=>field(x32,0)); // Decidable.decide
const k24=later(()=>x33=>x34=>x35=>now(k37)(later(()=>now(now(now(k28)(x33))(x34))(x35)))); // Ne
const k25=later(()=>x36=>field(x36,0)); // Stars.Given.who
const k26=later(()=>x37=>field(x37,1)); // Ui.Tx.who
const k27=later(()=>x38=>x39=>({c:0,f:[later(()=>now(k38)(later(()=>now(now(k23)(x38))(x39)))),later(()=>now(now(k39)(x38))(x39))]})); // instDecidableNot
const k28=later(()=>null); // Eq
const k29=later(()=>now(k40)); // instDecidableEqString
const k30=later(()=>x40=>field(x40,0)); // Stars.State.given
const k31=later(()=>x41=>x42=>x43=>x44=>x45=>now(now(now(now(now(k41)(x46=>null))(later(()=>now(now(k23)(x42))(x43))))(x45))(x44))(later(()=>now(now(k42)(x42))(x43)))); // dite
const k32=later(()=>null); // Nat.le
const k33=later(()=>x47=>x48=>now(now(now(now(k43)(x49=>now(k44)))(k2))(x48))(x47)); // Bool.and
const k34=later(()=>null); // instDecidableAnd._proof_1
const k35=later(()=>x50=>x51=>field(x51,0)); // Append.append
const k36=later(()=>_=>a=>b=>now(items(a).reduceRight((r,x)=>({c:1,f:[x,r]}),b))); // List.append
const k37=later(()=>x52=>null); // Not
const k38=later(()=>x53=>now(now(now(now(k43)(x54=>now(k44)))(k1))(k2))(x53)); // Bool.not
const k39=later(()=>null); // instDecidableNot._proof_1
const k40=later(()=>a=>b=>decided(now(a)===now(b))); // String.decEq
const k41=later(()=>x55=>x56=>x57=>x58=>now(now(now(now(k43)(x55))(x57))(x58))(x56)); // Bool.casesOn
const k42=later(()=>null); // Decidable.reflects_decide
const k43=later(()=>x59=>x60=>x61=>x62=>{const m=open(now(x62));switch(m.c){case 0:return now([x59,x60,x61].reduce((f,x)=>now(f)(x),r63));case 1:return now([x59,x60,x61].reduce((f,x)=>now(f)(x),r67));}return none();}); // Bool.rec
const k44=later(()=>null); // Bool
const roots = {"Stars.rules":k0};

const [, , start, apply] = read('Ui.Rules', roots["Stars.rules"]);
export default {
  reduce(state, tx) {
    let command;
    try { command = into('command', tx.payload); } catch { return { ok: false, code: 'app:not_a_command' }; }
    const [is, x] = read('Except', call(apply, state === null ? start : into('state', state), make('Ui.Tx', 'mk', tx.author, tx.account ?? tx.author, tx.opId, BigInt(tx.authorTimestampMs)), command));
    return is === 'ok' ? { ok: true, state: out('state', x) } : { ok: false, code: 'app:refused', detail: now(x) };
  },
  query(state) { return state === null ? out('state', start) : state; },
};
