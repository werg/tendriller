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
const forms = {"Ui.Rules":[["mk",3]],"Ui.World":[["mk",3]],"Ui.Tx":[["mk",4]],"Except":[["error",1],["ok",1]]}, kinds = {"Stars.State":{"fields":[["given",{"list":{"kind":"Stars.Given"}}]]},"Stars.Given":{"fields":[["who","text"],["stars","nat"]]},"Stars.Command":{"fields":[["stars","nat"]]}}, plainForms = {"state":{"kind":"Stars.State"},"command":{"kind":"Stars.Command"}};
const bool = b => now(b ? k1 : k2), decided = b => ({ c: 0, f: [bool(b), null] });
const r72=later(()=>x73=>x74=>x75=>now(x74));
const r76=later(()=>x77=>x78=>x79=>now(x79));
const r153=later(()=>x154=>x155=>x156=>now(x155));
const r157=later(()=>x158=>x159=>x160=>x161=>now(now(x160)(x161))(later(()=>now(now(now(now(k77)(x158))(x159))(x160))(x161))));
const k0=later(()=>({c:0,f:[later(()=>({c:0,f:[k3,k4,k5]})),later(()=>({c:0,f:[later(()=>({c:0,f:[]}))]})),x0=>x1=>x2=>now(now(now(now(now(k6)(later(()=>now(now(k7)(k8))(k3))))(later(()=>now(now(k9)(later(()=>now(now(now(now(k10)(k11))(k12))(later(()=>now(now(now(k13)(k11))(1n))(later(()=>now(k14)(1n))))))(later(()=>now(k15)(x2))))))(later(()=>now(now(now(now(k10)(k11))(k12))(later(()=>now(k15)(x2))))(later(()=>now(now(now(k13)(k11))(5n))(later(()=>now(k14)(5n))))))))))(later(()=>now(now(now(now(k16)(later(()=>now(now(now(now(k10)(k11))(k12))(later(()=>now(now(now(k13)(k11))(1n))(later(()=>now(k14)(1n))))))(later(()=>now(k15)(x2))))))(later(()=>now(now(now(now(k10)(k11))(k12))(later(()=>now(k15)(x2))))(later(()=>now(now(now(k13)(k11))(5n))(later(()=>now(k14)(5n))))))))(later(()=>now(now(k17)(later(()=>now(now(now(k13)(k11))(1n))(later(()=>now(k14)(1n))))))(later(()=>now(k15)(x2))))))(later(()=>now(now(k17)(later(()=>now(k15)(x2))))(later(()=>now(now(now(k13)(k11))(5n))(later(()=>now(k14)(5n))))))))))(later(()=>({c:1,f:[later(()=>({c:0,f:[later(()=>now(now(now(now(now(now(k18)(later(()=>now(k19)(k20))))(later(()=>now(k19)(k20))))(later(()=>now(k19)(k20))))(later(()=>now(now(k21)(later(()=>now(k19)(k20))))(later(()=>now(k22)(k20))))))(later(()=>now(now(now(k23)(k20))(x3=>now(now(k24)(later(()=>now(now(now(k25)(k8))(later(()=>now(k26)(x3))))(later(()=>now(k27)(x1))))))(later(()=>now(now(k28)(later(()=>now(now(now(k29)(k8))(later(()=>now(k26)(x3))))(later(()=>now(k27)(x1))))))(later(()=>now(now(k30)(later(()=>now(k26)(x3))))(later(()=>now(k27)(x1)))))))))(later(()=>now(k31)(x0))))))(later(()=>({c:1,f:[later(()=>({c:0,f:[later(()=>now(k27)(x1)),later(()=>now(k15)(x2))]})),later(()=>({c:0,f:[]}))]}))))]}))]}))))(later(()=>({c:0,f:["Give one to five stars"]})))]})); // Stars.rules
const k1=later(()=>({c:1,f:[]})); // Bool.true
const k2=later(()=>({c:0,f:[]})); // Bool.false
const k3=later(()=>null); // Stars.State
const k4=later(()=>null); // Stars.Command
const k5=later(()=>x4=>x5=>x6=>now(now(now(now(now(k6)(later(()=>now(k32)(k33))))(later(()=>now(now(k9)(later(()=>now(now(now(now(k10)(k11))(k12))(later(()=>now(now(now(k13)(k11))(1n))(later(()=>now(k14)(1n))))))(later(()=>now(k15)(x6))))))(later(()=>now(now(now(now(k10)(k11))(k12))(later(()=>now(k15)(x6))))(later(()=>now(now(now(k13)(k11))(5n))(later(()=>now(k14)(5n))))))))))(later(()=>now(now(now(now(k16)(later(()=>now(now(now(now(k10)(k11))(k12))(later(()=>now(now(now(k13)(k11))(1n))(later(()=>now(k14)(1n))))))(later(()=>now(k15)(x6))))))(later(()=>now(now(now(now(k10)(k11))(k12))(later(()=>now(k15)(x6))))(later(()=>now(now(now(k13)(k11))(5n))(later(()=>now(k14)(5n))))))))(later(()=>now(now(k17)(later(()=>now(now(now(k13)(k11))(1n))(later(()=>now(k14)(1n))))))(later(()=>now(k15)(x6))))))(later(()=>now(now(k17)(later(()=>now(k15)(x6))))(later(()=>now(now(now(k13)(k11))(5n))(later(()=>now(k14)(5n))))))))))(later(()=>({c:1,f:[later(()=>({c:0,f:[k34,later(()=>now(k35)(later(()=>now(k15)(x6)))),later(()=>({c:0,f:[]})),later(()=>({c:0,f:[]})),"en"]}))]}))))(later(()=>({c:0,f:[]})))); // Stars.means
const k6=later(()=>x7=>x8=>x9=>x10=>x11=>now(now(now(now(now(k36)(x7))(x8))(x9))(x12=>now(x10)))(x13=>now(x11))); // ite
const k7=later(()=>null); // Except
const k8=later(()=>null); // String
const k9=later(()=>null); // And
const k10=later(()=>x14=>x15=>field(x15,0)); // LE.le
const k11=later(()=>null); // Nat
const k12=later(()=>({c:0,f:[k37]})); // instLENat
const k13=later(()=>x16=>x17=>x18=>field(x18,0)); // OfNat.ofNat
const k14=later(()=>x19=>({c:0,f:[x19]})); // instOfNatNat
const k15=later(()=>x20=>field(x20,0)); // Stars.Command.stars
const k16=later(()=>x21=>x22=>x23=>x24=>({c:0,f:[later(()=>now(now(k38)(later(()=>now(now(k24)(x21))(x23))))(later(()=>now(now(k24)(x22))(x24)))),later(()=>now(now(now(now(k39)(x21))(x22))(x23))(x24))]})); // instDecidableAnd
const k17=later(()=>a=>b=>((a,b)=>decided(a<=b))(now(a),now(b))); // Nat.decLe
const k18=later(()=>x25=>x26=>x27=>x28=>field(x28,0)); // HAppend.hAppend
const k19=later(()=>null); // List
const k20=later(()=>null); // Stars.Given
const k21=later(()=>x29=>x30=>({c:0,f:[x31=>x32=>now(now(now(now(k40)(x29))(x30))(x31))(x32)]})); // instHAppendOfAppend
const k22=later(()=>x33=>({c:0,f:[later(()=>now(k41)(x33))]})); // List.instAppend
const k23=later(()=>_=>p=>l=>now(list(items(l).filter(x=>now(now(p)(x)).c===1)))); // List.filter
const k24=later(()=>x34=>x35=>field(x35,0)); // Decidable.decide
const k25=later(()=>x36=>x37=>x38=>now(k42)(later(()=>now(now(now(k29)(x36))(x37))(x38)))); // Ne
const k26=later(()=>x39=>field(x39,0)); // Stars.Given.who
const k27=later(()=>x40=>field(x40,1)); // Ui.Tx.who
const k28=later(()=>x41=>x42=>({c:0,f:[later(()=>now(k43)(later(()=>now(now(k24)(x41))(x42)))),later(()=>now(now(k44)(x41))(x42))]})); // instDecidableNot
const k29=later(()=>null); // Eq
const k30=later(()=>now(k45)); // instDecidableEqString
const k31=later(()=>x43=>field(x43,0)); // Stars.State.given
const k32=later(()=>null); // Option
const k33=later(()=>null); // Ui.Sentence
const k34=later(()=>({c:0,f:[]})); // Ui.PlaceKind.action
const k35=later(()=>x44=>now(now(now(now(now(now(k18)(k8))(k8))(k8))(later(()=>now(now(k21)(k8))(k46))))(later(()=>now(now(now(now(now(now(k18)(k8))(k8))(k8))(later(()=>now(now(k21)(k8))(k46))))("Give "))(later(()=>now(now(now(k47)(k11))(k48))(x44))))))(later(()=>now(now(now(now(now(k6)(k8))(later(()=>now(now(now(k29)(k11))(x44))(later(()=>now(now(now(k13)(k11))(1n))(later(()=>now(k14)(1n))))))))(later(()=>now(now(k49)(x44))(later(()=>now(now(now(k13)(k11))(1n))(later(()=>now(k14)(1n))))))))(" star"))(" stars")))); // Stars.words
const k36=later(()=>x45=>x46=>x47=>x48=>x49=>now(now(now(now(now(k50)(x50=>null))(later(()=>now(now(k24)(x46))(x47))))(x49))(x48))(later(()=>now(now(k51)(x46))(x47)))); // dite
const k37=later(()=>null); // Nat.le
const k38=later(()=>x51=>x52=>now(now(now(now(k52)(x53=>now(k53)))(k2))(x52))(x51)); // Bool.and
const k39=later(()=>null); // instDecidableAnd._proof_1
const k40=later(()=>x54=>x55=>field(x55,0)); // Append.append
const k41=later(()=>_=>a=>b=>now(items(a).reduceRight((r,x)=>({c:1,f:[x,r]}),b))); // List.append
const k42=later(()=>x56=>null); // Not
const k43=later(()=>x57=>now(now(now(now(k52)(x58=>now(k53)))(k1))(k2))(x57)); // Bool.not
const k44=later(()=>null); // instDecidableNot._proof_1
const k45=later(()=>a=>b=>decided(now(a)===now(b))); // String.decEq
const k46=later(()=>({c:0,f:[x59=>x60=>now(now(k54)(x59))(x60)]})); // instAppendString
const k47=later(()=>x61=>x62=>field(x62,0)); // ToString.toString
const k48=later(()=>({c:0,f:[x63=>now(k55)(x63)]})); // instToStringNat
const k49=later(()=>now(k56)); // instDecidableEqNat
const k50=later(()=>x64=>x65=>x66=>x67=>now(now(now(now(k52)(x64))(x66))(x67))(x65)); // Bool.casesOn
const k51=later(()=>null); // Decidable.reflects_decide
const k52=later(()=>x68=>x69=>x70=>x71=>{const m=open(now(x71));switch(m.c){case 0:return now([x68,x69,x70].reduce((f,x)=>now(f)(x),r72));case 1:return now([x68,x69,x70].reduce((f,x)=>now(f)(x),r76));}return none();}); // Bool.rec
const k53=later(()=>null); // Bool
const k54=later(()=>a=>b=>now(a)+now(b)); // String.append
const k55=later(()=>x80=>now(k57)(later(()=>now(now(k58)(later(()=>now(now(now(k13)(k11))(10n))(later(()=>now(k14)(10n))))))(x80)))); // Nat.repr
const k56=later(()=>a=>b=>((a,b)=>decided(a===b))(now(a),now(b))); // Nat.decEq
const k57=later(()=>l=>textOf(l)); // String.ofList
const k58=later(()=>x81=>x82=>now(now(now(now(k59)(x81))(later(()=>now(now(now(now(now(now(k60)(k11))(k11))(k11))(later(()=>now(now(k61)(k11))(k62))))(x82))(later(()=>now(now(now(k13)(k11))(1n))(later(()=>now(k14)(1n))))))))(x82))(later(()=>({c:0,f:[]})))); // Nat.toDigits
const k59=later(()=>x83=>x84=>x85=>x86=>now(now(now(now(now(k63)(x87=>null))(x84))(later(()=>now(k64)(x83))))(x85))(x86)); // Nat.toDigitsCore
const k60=later(()=>x88=>x89=>x90=>x91=>field(x91,0)); // HAdd.hAdd
const k61=later(()=>x92=>x93=>({c:0,f:[x94=>x95=>now(now(now(now(k65)(x92))(x93))(x94))(x95)]})); // instHAdd
const k62=later(()=>({c:0,f:[k66]})); // instAddNat
const k63=later(()=>x96=>x97=>x98=>field(later(()=>now(now(now(k67)(x96))(x97))(x98)),0)); // Nat.brecOn
const k64=later(()=>x99=>x100=>x101=>x102=>x103=>now(now(now(now(now(now(now(k68)(x104=>x105=>x106=>null))(x100))(x102))(x103))(x107=>x108=>x109=>now(x108)))(x110=>x111=>x112=>x113=>(x114=>(x115=>now(now(now(now(now(k6)(later(()=>now(k19)(k69))))(later(()=>now(now(now(k29)(k11))(x115))(later(()=>now(now(now(k13)(k11))(0n))(later(()=>now(k14)(0n))))))))(later(()=>now(now(k49)(x115))(later(()=>now(now(now(k13)(k11))(0n))(later(()=>now(k14)(0n))))))))(later(()=>({c:1,f:[x114,x112]}))))(later(()=>now(field(x113,0)(x115))(later(()=>({c:1,f:[x114,x112]}))))))(later(()=>now(now(now(now(now(now(k70)(k11))(k11))(k11))(later(()=>now(now(k71)(k11))(k72))))(x111))(x99))))(later(()=>now(k73)(later(()=>now(now(now(now(now(now(k74)(k11))(k11))(k11))(later(()=>now(now(k75)(k11))(k76))))(x111))(x99)))))))(x101)); // Nat.toDigitsCore._f
const k65=later(()=>x116=>x117=>field(x117,0)); // Add.add
const k66=later(()=>a=>b=>((a,b)=>a+b)(now(a),now(b))); // Nat.add
const k67=later(()=>x118=>x119=>x120=>now(now(now(now(k77)(x121=>now(now(k78)(later(()=>now(x118)(x121))))(later(()=>now(now(k79)(x118))(x121)))))(later(()=>({c:0,f:[later(()=>now(now(x120)(k80))(k81)),k81]}))))(x122=>x123=>({c:0,f:[later(()=>now(now(x120)(later(()=>now(k82)(x122))))(x123)),x123]})))(x119)); // Nat.brecOn.go
const k68=later(()=>x124=>x125=>x126=>x127=>x128=>x129=>now(now(now(now(k83)(x130=>now(now(now(x124)(x130))(x126))(x127)))(x125))(later(()=>now(now(x128)(x126))(x127))))(x131=>now(now(now(x129)(x131))(x126))(x127))); // _private.Init.Data.Repr.0.Nat.toDigitsCore.match_1
const k69=later(()=>null); // Char
const k70=later(()=>x132=>x133=>x134=>x135=>field(x135,0)); // HDiv.hDiv
const k71=later(()=>x136=>x137=>({c:0,f:[x138=>x139=>now(now(now(now(k84)(x136))(x137))(x138))(x139)]})); // instHDiv
const k72=later(()=>({c:0,f:[k85]})); // Nat.instDiv
const k73=later(()=>x140=>now(now(now(now(now(k6)(k69))(later(()=>now(now(now(k29)(k11))(x140))(later(()=>now(now(now(k13)(k11))(0n))(later(()=>now(k14)(0n))))))))(later(()=>now(now(k49)(x140))(later(()=>now(now(now(k13)(k11))(0n))(later(()=>now(k14)(0n))))))))(later(()=>now(k86)(48n))))(later(()=>now(now(now(now(now(k6)(k69))(later(()=>now(now(now(k29)(k11))(x140))(later(()=>now(now(now(k13)(k11))(1n))(later(()=>now(k14)(1n))))))))(later(()=>now(now(k49)(x140))(later(()=>now(now(now(k13)(k11))(1n))(later(()=>now(k14)(1n))))))))(later(()=>now(k86)(49n))))(later(()=>now(now(now(now(now(k6)(k69))(later(()=>now(now(now(k29)(k11))(x140))(later(()=>now(now(now(k13)(k11))(2n))(later(()=>now(k14)(2n))))))))(later(()=>now(now(k49)(x140))(later(()=>now(now(now(k13)(k11))(2n))(later(()=>now(k14)(2n))))))))(later(()=>now(k86)(50n))))(later(()=>now(now(now(now(now(k6)(k69))(later(()=>now(now(now(k29)(k11))(x140))(later(()=>now(now(now(k13)(k11))(3n))(later(()=>now(k14)(3n))))))))(later(()=>now(now(k49)(x140))(later(()=>now(now(now(k13)(k11))(3n))(later(()=>now(k14)(3n))))))))(later(()=>now(k86)(51n))))(later(()=>now(now(now(now(now(k6)(k69))(later(()=>now(now(now(k29)(k11))(x140))(later(()=>now(now(now(k13)(k11))(4n))(later(()=>now(k14)(4n))))))))(later(()=>now(now(k49)(x140))(later(()=>now(now(now(k13)(k11))(4n))(later(()=>now(k14)(4n))))))))(later(()=>now(k86)(52n))))(later(()=>now(now(now(now(now(k6)(k69))(later(()=>now(now(now(k29)(k11))(x140))(later(()=>now(now(now(k13)(k11))(5n))(later(()=>now(k14)(5n))))))))(later(()=>now(now(k49)(x140))(later(()=>now(now(now(k13)(k11))(5n))(later(()=>now(k14)(5n))))))))(later(()=>now(k86)(53n))))(later(()=>now(now(now(now(now(k6)(k69))(later(()=>now(now(now(k29)(k11))(x140))(later(()=>now(now(now(k13)(k11))(6n))(later(()=>now(k14)(6n))))))))(later(()=>now(now(k49)(x140))(later(()=>now(now(now(k13)(k11))(6n))(later(()=>now(k14)(6n))))))))(later(()=>now(k86)(54n))))(later(()=>now(now(now(now(now(k6)(k69))(later(()=>now(now(now(k29)(k11))(x140))(later(()=>now(now(now(k13)(k11))(7n))(later(()=>now(k14)(7n))))))))(later(()=>now(now(k49)(x140))(later(()=>now(now(now(k13)(k11))(7n))(later(()=>now(k14)(7n))))))))(later(()=>now(k86)(55n))))(later(()=>now(now(now(now(now(k6)(k69))(later(()=>now(now(now(k29)(k11))(x140))(later(()=>now(now(now(k13)(k11))(8n))(later(()=>now(k14)(8n))))))))(later(()=>now(now(k49)(x140))(later(()=>now(now(now(k13)(k11))(8n))(later(()=>now(k14)(8n))))))))(later(()=>now(k86)(56n))))(later(()=>now(now(now(now(now(k6)(k69))(later(()=>now(now(now(k29)(k11))(x140))(later(()=>now(now(now(k13)(k11))(9n))(later(()=>now(k14)(9n))))))))(later(()=>now(now(k49)(x140))(later(()=>now(now(now(k13)(k11))(9n))(later(()=>now(k14)(9n))))))))(later(()=>now(k86)(57n))))(later(()=>now(now(now(now(now(k6)(k69))(later(()=>now(now(now(k29)(k11))(x140))(later(()=>now(now(now(k13)(k11))(10n))(later(()=>now(k14)(10n))))))))(later(()=>now(now(k49)(x140))(later(()=>now(now(now(k13)(k11))(10n))(later(()=>now(k14)(10n))))))))(later(()=>now(k86)(97n))))(later(()=>now(now(now(now(now(k6)(k69))(later(()=>now(now(now(k29)(k11))(x140))(later(()=>now(now(now(k13)(k11))(11n))(later(()=>now(k14)(11n))))))))(later(()=>now(now(k49)(x140))(later(()=>now(now(now(k13)(k11))(11n))(later(()=>now(k14)(11n))))))))(later(()=>now(k86)(98n))))(later(()=>now(now(now(now(now(k6)(k69))(later(()=>now(now(now(k29)(k11))(x140))(later(()=>now(now(now(k13)(k11))(12n))(later(()=>now(k14)(12n))))))))(later(()=>now(now(k49)(x140))(later(()=>now(now(now(k13)(k11))(12n))(later(()=>now(k14)(12n))))))))(later(()=>now(k86)(99n))))(later(()=>now(now(now(now(now(k6)(k69))(later(()=>now(now(now(k29)(k11))(x140))(later(()=>now(now(now(k13)(k11))(13n))(later(()=>now(k14)(13n))))))))(later(()=>now(now(k49)(x140))(later(()=>now(now(now(k13)(k11))(13n))(later(()=>now(k14)(13n))))))))(later(()=>now(k86)(100n))))(later(()=>now(now(now(now(now(k6)(k69))(later(()=>now(now(now(k29)(k11))(x140))(later(()=>now(now(now(k13)(k11))(14n))(later(()=>now(k14)(14n))))))))(later(()=>now(now(k49)(x140))(later(()=>now(now(now(k13)(k11))(14n))(later(()=>now(k14)(14n))))))))(later(()=>now(k86)(101n))))(later(()=>now(now(now(now(now(k6)(k69))(later(()=>now(now(now(k29)(k11))(x140))(later(()=>now(now(now(k13)(k11))(15n))(later(()=>now(k14)(15n))))))))(later(()=>now(now(k49)(x140))(later(()=>now(now(now(k13)(k11))(15n))(later(()=>now(k14)(15n))))))))(later(()=>now(k86)(102n))))(later(()=>now(k86)(42n)))))))))))))))))))))))))))))))))); // Nat.digitChar
const k74=later(()=>x141=>x142=>x143=>x144=>field(x144,0)); // HMod.hMod
const k75=later(()=>x145=>x146=>({c:0,f:[x147=>x148=>now(now(now(now(k87)(x145))(x146))(x147))(x148)]})); // instHMod
const k76=later(()=>({c:0,f:[k88]})); // Nat.instMod
const k77=later(()=>x149=>x150=>x151=>x152=>{const m=open(now(x152));switch(m.c){case 0:return now([x149,x150,x151].reduce((f,x)=>now(f)(x),r153));case 1:return now([x149,x150,x151,m.f[0]].reduce((f,x)=>now(f)(x),r157));}return none();}); // Nat.rec
const k78=later(()=>null); // PProd
const k79=later(()=>x162=>x163=>now(now(now(now(k77)(x164=>null))(k89))(x165=>x166=>now(now(k78)(later(()=>now(x162)(x165))))(x166)))(x163)); // Nat.below
const k80=later(()=>0n); // Nat.zero
const k81=later(()=>({c:0,f:[]})); // PUnit.unit
const k82=later(()=>n=>now(n)+1n); // Nat.succ
const k83=later(()=>x167=>x168=>x169=>x170=>now(now(now(now(k77)(x167))(x169))(x171=>x172=>now(x170)(x171)))(x168)); // Nat.casesOn
const k84=later(()=>x173=>x174=>field(x174,0)); // Div.div
const k85=later(()=>a=>b=>((a,b)=>b===0n?0n:a/b)(now(a),now(b))); // Nat.div
const k86=later(()=>x175=>now(now(now(now(now(k36)(k69))(later(()=>now(k90)(x175))))(later(()=>now(now(now(now(k91)(later(()=>now(now(now(now(k92)(k11))(k93))(x175))(later(()=>now(now(now(k13)(k11))(55296n))(later(()=>now(k14)(55296n))))))))(later(()=>now(now(k9)(later(()=>now(now(now(now(k92)(k11))(k93))(later(()=>now(now(now(k13)(k11))(57343n))(later(()=>now(k14)(57343n))))))(x175))))(later(()=>now(now(now(now(k92)(k11))(k93))(x175))(later(()=>now(now(now(k13)(k11))(1114112n))(later(()=>now(k14)(1114112n))))))))))(later(()=>now(now(k94)(x175))(later(()=>now(now(now(k13)(k11))(55296n))(later(()=>now(k14)(55296n))))))))(later(()=>now(now(now(now(k16)(later(()=>now(now(now(now(k92)(k11))(k93))(later(()=>now(now(now(k13)(k11))(57343n))(later(()=>now(k14)(57343n))))))(x175))))(later(()=>now(now(now(now(k92)(k11))(k93))(x175))(later(()=>now(now(now(k13)(k11))(1114112n))(later(()=>now(k14)(1114112n))))))))(later(()=>now(now(k94)(later(()=>now(now(now(k13)(k11))(57343n))(later(()=>now(k14)(57343n))))))(x175))))(later(()=>now(now(k94)(x175))(later(()=>now(now(now(k13)(k11))(1114112n))(later(()=>now(k14)(1114112n))))))))))))(x176=>now(now(k95)(x175))(x176)))(x177=>({c:0,f:[later(()=>({c:0,f:[later(()=>now(now(now(k96)(later(()=>now(now(now(k13)(k11))(32n))(later(()=>now(k14)(32n))))))(later(()=>now(now(now(k13)(k11))(0n))(later(()=>now(k14)(0n))))))(k97))]})),k98]}))); // Char.ofNat
const k87=later(()=>x178=>x179=>field(x179,0)); // Mod.mod
const k88=later(()=>a=>b=>((a,b)=>b===0n?a:a%b)(now(a),now(b))); // Nat.mod
const k89=later(()=>null); // PUnit
const k90=later(()=>x180=>now(now(k99)(later(()=>now(now(now(now(k92)(k11))(k93))(x180))(later(()=>now(now(now(k13)(k11))(55296n))(later(()=>now(k14)(55296n))))))))(later(()=>now(now(k9)(later(()=>now(now(now(now(k92)(k11))(k93))(later(()=>now(now(now(k13)(k11))(57343n))(later(()=>now(k14)(57343n))))))(x180))))(later(()=>now(now(now(now(k92)(k11))(k93))(x180))(later(()=>now(now(now(k13)(k11))(1114112n))(later(()=>now(k14)(1114112n)))))))))); // Nat.isValidChar
const k91=later(()=>x181=>x182=>x183=>x184=>({c:0,f:[later(()=>now(now(k100)(later(()=>now(now(k24)(x181))(x183))))(later(()=>now(now(k24)(x182))(x184)))),later(()=>now(now(now(now(k101)(x181))(x182))(x183))(x184))]})); // instDecidableOr
const k92=later(()=>x185=>x186=>field(x186,0)); // LT.lt
const k93=later(()=>({c:0,f:[k102]})); // instLTNat
const k94=later(()=>a=>b=>((a,b)=>decided(a<b))(now(a),now(b))); // Nat.decLt
const k95=later(()=>x187=>x188=>({c:0,f:[later(()=>({c:0,f:[later(()=>now(now(now(k96)(later(()=>now(now(now(k13)(k11))(32n))(later(()=>now(k14)(32n))))))(x187))(later(()=>now(now(k103)(x187))(x188))))]})),x188]})); // Char.ofNatAux
const k96=later(()=>x189=>x190=>x191=>({c:0,f:[later(()=>({c:0,f:[x190,x191]}))]})); // BitVec.ofNatLT
const k97=later(()=>null); // Char.ofNat._proof_1
const k98=later(()=>null); // Char.ofNat._proof_2
const k99=later(()=>null); // Or
const k100=later(()=>x192=>x193=>now(now(now(now(k52)(x194=>now(k53)))(x193))(k1))(x192)); // Bool.or
const k101=later(()=>null); // instDecidableOr._proof_1
const k102=later(()=>x195=>x196=>now(now(k37)(later(()=>now(k82)(x195))))(x196)); // Nat.lt
const k103=later(()=>x197=>now(k104)(x197)); // Char.ofNatAux._private_1
const k104=later(()=>null); // _private.Init.Prelude.0.isValidChar_UInt32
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
