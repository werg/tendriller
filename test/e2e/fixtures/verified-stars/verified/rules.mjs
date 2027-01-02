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
const forms = {"Ui.Rules":[["mk",3]],"Ui.World":[["mk",6]],"Ui.Tx":[["mk",4]],"Except":[["error",1],["ok",1]]}, kinds = {"Stars.State":{"fields":[["given",{"list":{"kind":"Stars.Given"}}]]},"Stars.Given":{"fields":[["who","text"],["stars","nat"]]},"Stars.Command":{"fields":[["stars","nat"]]}}, plainForms = {"state":{"kind":"Stars.State"},"command":{"kind":"Stars.Command"}};
const bool = b => now(b ? k1 : k2), decided = b => ({ c: 0, f: [bool(b), null] });
const r78=later(()=>x79=>x80=>x81=>now(x80));
const r82=later(()=>x83=>x84=>x85=>now(x85));
const r159=later(()=>x160=>x161=>x162=>now(x161));
const r163=later(()=>x164=>x165=>x166=>x167=>now(now(x166)(x167))(later(()=>now(now(now(now(k78)(x164))(x165))(x166))(x167))));
const k0=later(()=>({c:0,f:[later(()=>({c:0,f:[k3,k4,k5,x0=>x1=>x2=>({c:0,f:[]}),later(()=>({c:1,f:["en",later(()=>({c:0,f:[]}))]})),x3=>x4=>now(k6)(x3)]})),later(()=>({c:0,f:[later(()=>({c:0,f:[]}))]})),x5=>x6=>x7=>now(now(now(now(now(k7)(later(()=>now(now(k8)(k9))(k3))))(later(()=>now(now(k10)(later(()=>now(now(now(now(k11)(k12))(k13))(later(()=>now(now(now(k14)(k12))(1n))(later(()=>now(k15)(1n))))))(later(()=>now(k16)(x7))))))(later(()=>now(now(now(now(k11)(k12))(k13))(later(()=>now(k16)(x7))))(later(()=>now(now(now(k14)(k12))(5n))(later(()=>now(k15)(5n))))))))))(later(()=>now(now(now(now(k17)(later(()=>now(now(now(now(k11)(k12))(k13))(later(()=>now(now(now(k14)(k12))(1n))(later(()=>now(k15)(1n))))))(later(()=>now(k16)(x7))))))(later(()=>now(now(now(now(k11)(k12))(k13))(later(()=>now(k16)(x7))))(later(()=>now(now(now(k14)(k12))(5n))(later(()=>now(k15)(5n))))))))(later(()=>now(now(k18)(later(()=>now(now(now(k14)(k12))(1n))(later(()=>now(k15)(1n))))))(later(()=>now(k16)(x7))))))(later(()=>now(now(k18)(later(()=>now(k16)(x7))))(later(()=>now(now(now(k14)(k12))(5n))(later(()=>now(k15)(5n))))))))))(later(()=>({c:1,f:[later(()=>({c:0,f:[later(()=>now(now(now(now(now(now(k19)(later(()=>now(k20)(k21))))(later(()=>now(k20)(k21))))(later(()=>now(k20)(k21))))(later(()=>now(now(k22)(later(()=>now(k20)(k21))))(later(()=>now(k23)(k21))))))(later(()=>now(now(now(k24)(k21))(x8=>now(now(k25)(later(()=>now(now(now(k26)(k9))(later(()=>now(k27)(x8))))(later(()=>now(k28)(x6))))))(later(()=>now(now(k29)(later(()=>now(now(now(k30)(k9))(later(()=>now(k27)(x8))))(later(()=>now(k28)(x6))))))(later(()=>now(now(k31)(later(()=>now(k27)(x8))))(later(()=>now(k28)(x6)))))))))(later(()=>now(k32)(x5))))))(later(()=>({c:1,f:[later(()=>({c:0,f:[later(()=>now(k28)(x6)),later(()=>now(k16)(x7))]})),later(()=>({c:0,f:[]}))]}))))]}))]}))))(later(()=>({c:0,f:["Give one to five stars"]})))]})); // Stars.rules
const k1=later(()=>({c:1,f:[]})); // Bool.true
const k2=later(()=>({c:0,f:[]})); // Bool.false
const k3=later(()=>null); // Stars.State
const k4=later(()=>null); // Stars.Command
const k5=later(()=>x9=>x10=>x11=>now(now(now(now(now(k7)(later(()=>now(k33)(k34))))(later(()=>now(now(k10)(later(()=>now(now(now(now(k11)(k12))(k13))(later(()=>now(now(now(k14)(k12))(1n))(later(()=>now(k15)(1n))))))(later(()=>now(k16)(x11))))))(later(()=>now(now(now(now(k11)(k12))(k13))(later(()=>now(k16)(x11))))(later(()=>now(now(now(k14)(k12))(5n))(later(()=>now(k15)(5n))))))))))(later(()=>now(now(now(now(k17)(later(()=>now(now(now(now(k11)(k12))(k13))(later(()=>now(now(now(k14)(k12))(1n))(later(()=>now(k15)(1n))))))(later(()=>now(k16)(x11))))))(later(()=>now(now(now(now(k11)(k12))(k13))(later(()=>now(k16)(x11))))(later(()=>now(now(now(k14)(k12))(5n))(later(()=>now(k15)(5n))))))))(later(()=>now(now(k18)(later(()=>now(now(now(k14)(k12))(1n))(later(()=>now(k15)(1n))))))(later(()=>now(k16)(x11))))))(later(()=>now(now(k18)(later(()=>now(k16)(x11))))(later(()=>now(now(now(k14)(k12))(5n))(later(()=>now(k15)(5n))))))))))(later(()=>({c:1,f:[later(()=>({c:0,f:[k35,later(()=>now(k36)(later(()=>now(k16)(x11)))),later(()=>({c:0,f:[]})),later(()=>({c:0,f:[]}))]}))]}))))(later(()=>({c:0,f:[]})))); // Stars.means
const k6=later(()=>x12=>field(x12,1)); // Ui.Reader.lang
const k7=later(()=>x13=>x14=>x15=>x16=>x17=>now(now(now(now(now(k37)(x13))(x14))(x15))(x18=>now(x16)))(x19=>now(x17))); // ite
const k8=later(()=>null); // Except
const k9=later(()=>null); // String
const k10=later(()=>null); // And
const k11=later(()=>x20=>x21=>field(x21,0)); // LE.le
const k12=later(()=>null); // Nat
const k13=later(()=>({c:0,f:[k38]})); // instLENat
const k14=later(()=>x22=>x23=>x24=>field(x24,0)); // OfNat.ofNat
const k15=later(()=>x25=>({c:0,f:[x25]})); // instOfNatNat
const k16=later(()=>x26=>field(x26,0)); // Stars.Command.stars
const k17=later(()=>x27=>x28=>x29=>x30=>({c:0,f:[later(()=>now(now(k39)(later(()=>now(now(k25)(x27))(x29))))(later(()=>now(now(k25)(x28))(x30)))),later(()=>now(now(now(now(k40)(x27))(x28))(x29))(x30))]})); // instDecidableAnd
const k18=later(()=>a=>b=>((a,b)=>decided(a<=b))(now(a),now(b))); // Nat.decLe
const k19=later(()=>x31=>x32=>x33=>x34=>field(x34,0)); // HAppend.hAppend
const k20=later(()=>null); // List
const k21=later(()=>null); // Stars.Given
const k22=later(()=>x35=>x36=>({c:0,f:[x37=>x38=>now(now(now(now(k41)(x35))(x36))(x37))(x38)]})); // instHAppendOfAppend
const k23=later(()=>x39=>({c:0,f:[later(()=>now(k42)(x39))]})); // List.instAppend
const k24=later(()=>_=>p=>l=>now(list(items(l).filter(x=>now(now(p)(x)).c===1)))); // List.filter
const k25=later(()=>x40=>x41=>field(x41,0)); // Decidable.decide
const k26=later(()=>x42=>x43=>x44=>now(k43)(later(()=>now(now(now(k30)(x42))(x43))(x44)))); // Ne
const k27=later(()=>x45=>field(x45,0)); // Stars.Given.who
const k28=later(()=>x46=>field(x46,1)); // Ui.Tx.who
const k29=later(()=>x47=>x48=>({c:0,f:[later(()=>now(k44)(later(()=>now(now(k25)(x47))(x48)))),later(()=>now(now(k45)(x47))(x48))]})); // instDecidableNot
const k30=later(()=>null); // Eq
const k31=later(()=>now(k46)); // instDecidableEqString
const k32=later(()=>x49=>field(x49,0)); // Stars.State.given
const k33=later(()=>null); // Option
const k34=later(()=>null); // Ui.Sentence
const k35=later(()=>({c:0,f:[]})); // Ui.PlaceKind.action
const k36=later(()=>x50=>now(now(now(now(now(now(k19)(k9))(k9))(k9))(later(()=>now(now(k22)(k9))(k47))))(later(()=>now(now(now(now(now(now(k19)(k9))(k9))(k9))(later(()=>now(now(k22)(k9))(k47))))("Give "))(later(()=>now(now(now(k48)(k12))(k49))(x50))))))(later(()=>now(now(now(now(now(k7)(k9))(later(()=>now(now(now(k30)(k12))(x50))(later(()=>now(now(now(k14)(k12))(1n))(later(()=>now(k15)(1n))))))))(later(()=>now(now(k50)(x50))(later(()=>now(now(now(k14)(k12))(1n))(later(()=>now(k15)(1n))))))))(" star"))(" stars")))); // Stars.words
const k37=later(()=>x51=>x52=>x53=>x54=>x55=>now(now(now(now(now(k51)(x56=>null))(later(()=>now(now(k25)(x52))(x53))))(x55))(x54))(later(()=>now(now(k52)(x52))(x53)))); // dite
const k38=later(()=>null); // Nat.le
const k39=later(()=>x57=>x58=>now(now(now(now(k53)(x59=>now(k54)))(k2))(x58))(x57)); // Bool.and
const k40=later(()=>null); // instDecidableAnd._proof_1
const k41=later(()=>x60=>x61=>field(x61,0)); // Append.append
const k42=later(()=>_=>a=>b=>now(items(a).reduceRight((r,x)=>({c:1,f:[x,r]}),b))); // List.append
const k43=later(()=>x62=>null); // Not
const k44=later(()=>x63=>now(now(now(now(k53)(x64=>now(k54)))(k1))(k2))(x63)); // Bool.not
const k45=later(()=>null); // instDecidableNot._proof_1
const k46=later(()=>a=>b=>decided(now(a)===now(b))); // String.decEq
const k47=later(()=>({c:0,f:[x65=>x66=>now(now(k55)(x65))(x66)]})); // instAppendString
const k48=later(()=>x67=>x68=>field(x68,0)); // ToString.toString
const k49=later(()=>({c:0,f:[x69=>now(k56)(x69)]})); // instToStringNat
const k50=later(()=>now(k57)); // instDecidableEqNat
const k51=later(()=>x70=>x71=>x72=>x73=>now(now(now(now(k53)(x70))(x72))(x73))(x71)); // Bool.casesOn
const k52=later(()=>null); // Decidable.reflects_decide
const k53=later(()=>x74=>x75=>x76=>x77=>{const m=open(now(x77));switch(m.c){case 0:return now([x74,x75,x76].reduce((f,x)=>now(f)(x),r78));case 1:return now([x74,x75,x76].reduce((f,x)=>now(f)(x),r82));}return none();}); // Bool.rec
const k54=later(()=>null); // Bool
const k55=later(()=>a=>b=>now(a)+now(b)); // String.append
const k56=later(()=>x86=>now(k58)(later(()=>now(now(k59)(later(()=>now(now(now(k14)(k12))(10n))(later(()=>now(k15)(10n))))))(x86)))); // Nat.repr
const k57=later(()=>a=>b=>((a,b)=>decided(a===b))(now(a),now(b))); // Nat.decEq
const k58=later(()=>l=>textOf(l)); // String.ofList
const k59=later(()=>x87=>x88=>now(now(now(now(k60)(x87))(later(()=>now(now(now(now(now(now(k61)(k12))(k12))(k12))(later(()=>now(now(k62)(k12))(k63))))(x88))(later(()=>now(now(now(k14)(k12))(1n))(later(()=>now(k15)(1n))))))))(x88))(later(()=>({c:0,f:[]})))); // Nat.toDigits
const k60=later(()=>x89=>x90=>x91=>x92=>now(now(now(now(now(k64)(x93=>null))(x90))(later(()=>now(k65)(x89))))(x91))(x92)); // Nat.toDigitsCore
const k61=later(()=>x94=>x95=>x96=>x97=>field(x97,0)); // HAdd.hAdd
const k62=later(()=>x98=>x99=>({c:0,f:[x100=>x101=>now(now(now(now(k66)(x98))(x99))(x100))(x101)]})); // instHAdd
const k63=later(()=>({c:0,f:[k67]})); // instAddNat
const k64=later(()=>x102=>x103=>x104=>field(later(()=>now(now(now(k68)(x102))(x103))(x104)),0)); // Nat.brecOn
const k65=later(()=>x105=>x106=>x107=>x108=>x109=>now(now(now(now(now(now(now(k69)(x110=>x111=>x112=>null))(x106))(x108))(x109))(x113=>x114=>x115=>now(x114)))(x116=>x117=>x118=>x119=>(x120=>(x121=>now(now(now(now(now(k7)(later(()=>now(k20)(k70))))(later(()=>now(now(now(k30)(k12))(x121))(later(()=>now(now(now(k14)(k12))(0n))(later(()=>now(k15)(0n))))))))(later(()=>now(now(k50)(x121))(later(()=>now(now(now(k14)(k12))(0n))(later(()=>now(k15)(0n))))))))(later(()=>({c:1,f:[x120,x118]}))))(later(()=>now(field(x119,0)(x121))(later(()=>({c:1,f:[x120,x118]}))))))(later(()=>now(now(now(now(now(now(k71)(k12))(k12))(k12))(later(()=>now(now(k72)(k12))(k73))))(x117))(x105))))(later(()=>now(k74)(later(()=>now(now(now(now(now(now(k75)(k12))(k12))(k12))(later(()=>now(now(k76)(k12))(k77))))(x117))(x105)))))))(x107)); // Nat.toDigitsCore._f
const k66=later(()=>x122=>x123=>field(x123,0)); // Add.add
const k67=later(()=>a=>b=>((a,b)=>a+b)(now(a),now(b))); // Nat.add
const k68=later(()=>x124=>x125=>x126=>now(now(now(now(k78)(x127=>now(now(k79)(later(()=>now(x124)(x127))))(later(()=>now(now(k80)(x124))(x127)))))(later(()=>({c:0,f:[later(()=>now(now(x126)(k81))(k82)),k82]}))))(x128=>x129=>({c:0,f:[later(()=>now(now(x126)(later(()=>now(k83)(x128))))(x129)),x129]})))(x125)); // Nat.brecOn.go
const k69=later(()=>x130=>x131=>x132=>x133=>x134=>x135=>now(now(now(now(k84)(x136=>now(now(now(x130)(x136))(x132))(x133)))(x131))(later(()=>now(now(x134)(x132))(x133))))(x137=>now(now(now(x135)(x137))(x132))(x133))); // _private.Init.Data.Repr.0.Nat.toDigitsCore.match_1
const k70=later(()=>null); // Char
const k71=later(()=>x138=>x139=>x140=>x141=>field(x141,0)); // HDiv.hDiv
const k72=later(()=>x142=>x143=>({c:0,f:[x144=>x145=>now(now(now(now(k85)(x142))(x143))(x144))(x145)]})); // instHDiv
const k73=later(()=>({c:0,f:[k86]})); // Nat.instDiv
const k74=later(()=>x146=>now(now(now(now(now(k7)(k70))(later(()=>now(now(now(k30)(k12))(x146))(later(()=>now(now(now(k14)(k12))(0n))(later(()=>now(k15)(0n))))))))(later(()=>now(now(k50)(x146))(later(()=>now(now(now(k14)(k12))(0n))(later(()=>now(k15)(0n))))))))(later(()=>now(k87)(48n))))(later(()=>now(now(now(now(now(k7)(k70))(later(()=>now(now(now(k30)(k12))(x146))(later(()=>now(now(now(k14)(k12))(1n))(later(()=>now(k15)(1n))))))))(later(()=>now(now(k50)(x146))(later(()=>now(now(now(k14)(k12))(1n))(later(()=>now(k15)(1n))))))))(later(()=>now(k87)(49n))))(later(()=>now(now(now(now(now(k7)(k70))(later(()=>now(now(now(k30)(k12))(x146))(later(()=>now(now(now(k14)(k12))(2n))(later(()=>now(k15)(2n))))))))(later(()=>now(now(k50)(x146))(later(()=>now(now(now(k14)(k12))(2n))(later(()=>now(k15)(2n))))))))(later(()=>now(k87)(50n))))(later(()=>now(now(now(now(now(k7)(k70))(later(()=>now(now(now(k30)(k12))(x146))(later(()=>now(now(now(k14)(k12))(3n))(later(()=>now(k15)(3n))))))))(later(()=>now(now(k50)(x146))(later(()=>now(now(now(k14)(k12))(3n))(later(()=>now(k15)(3n))))))))(later(()=>now(k87)(51n))))(later(()=>now(now(now(now(now(k7)(k70))(later(()=>now(now(now(k30)(k12))(x146))(later(()=>now(now(now(k14)(k12))(4n))(later(()=>now(k15)(4n))))))))(later(()=>now(now(k50)(x146))(later(()=>now(now(now(k14)(k12))(4n))(later(()=>now(k15)(4n))))))))(later(()=>now(k87)(52n))))(later(()=>now(now(now(now(now(k7)(k70))(later(()=>now(now(now(k30)(k12))(x146))(later(()=>now(now(now(k14)(k12))(5n))(later(()=>now(k15)(5n))))))))(later(()=>now(now(k50)(x146))(later(()=>now(now(now(k14)(k12))(5n))(later(()=>now(k15)(5n))))))))(later(()=>now(k87)(53n))))(later(()=>now(now(now(now(now(k7)(k70))(later(()=>now(now(now(k30)(k12))(x146))(later(()=>now(now(now(k14)(k12))(6n))(later(()=>now(k15)(6n))))))))(later(()=>now(now(k50)(x146))(later(()=>now(now(now(k14)(k12))(6n))(later(()=>now(k15)(6n))))))))(later(()=>now(k87)(54n))))(later(()=>now(now(now(now(now(k7)(k70))(later(()=>now(now(now(k30)(k12))(x146))(later(()=>now(now(now(k14)(k12))(7n))(later(()=>now(k15)(7n))))))))(later(()=>now(now(k50)(x146))(later(()=>now(now(now(k14)(k12))(7n))(later(()=>now(k15)(7n))))))))(later(()=>now(k87)(55n))))(later(()=>now(now(now(now(now(k7)(k70))(later(()=>now(now(now(k30)(k12))(x146))(later(()=>now(now(now(k14)(k12))(8n))(later(()=>now(k15)(8n))))))))(later(()=>now(now(k50)(x146))(later(()=>now(now(now(k14)(k12))(8n))(later(()=>now(k15)(8n))))))))(later(()=>now(k87)(56n))))(later(()=>now(now(now(now(now(k7)(k70))(later(()=>now(now(now(k30)(k12))(x146))(later(()=>now(now(now(k14)(k12))(9n))(later(()=>now(k15)(9n))))))))(later(()=>now(now(k50)(x146))(later(()=>now(now(now(k14)(k12))(9n))(later(()=>now(k15)(9n))))))))(later(()=>now(k87)(57n))))(later(()=>now(now(now(now(now(k7)(k70))(later(()=>now(now(now(k30)(k12))(x146))(later(()=>now(now(now(k14)(k12))(10n))(later(()=>now(k15)(10n))))))))(later(()=>now(now(k50)(x146))(later(()=>now(now(now(k14)(k12))(10n))(later(()=>now(k15)(10n))))))))(later(()=>now(k87)(97n))))(later(()=>now(now(now(now(now(k7)(k70))(later(()=>now(now(now(k30)(k12))(x146))(later(()=>now(now(now(k14)(k12))(11n))(later(()=>now(k15)(11n))))))))(later(()=>now(now(k50)(x146))(later(()=>now(now(now(k14)(k12))(11n))(later(()=>now(k15)(11n))))))))(later(()=>now(k87)(98n))))(later(()=>now(now(now(now(now(k7)(k70))(later(()=>now(now(now(k30)(k12))(x146))(later(()=>now(now(now(k14)(k12))(12n))(later(()=>now(k15)(12n))))))))(later(()=>now(now(k50)(x146))(later(()=>now(now(now(k14)(k12))(12n))(later(()=>now(k15)(12n))))))))(later(()=>now(k87)(99n))))(later(()=>now(now(now(now(now(k7)(k70))(later(()=>now(now(now(k30)(k12))(x146))(later(()=>now(now(now(k14)(k12))(13n))(later(()=>now(k15)(13n))))))))(later(()=>now(now(k50)(x146))(later(()=>now(now(now(k14)(k12))(13n))(later(()=>now(k15)(13n))))))))(later(()=>now(k87)(100n))))(later(()=>now(now(now(now(now(k7)(k70))(later(()=>now(now(now(k30)(k12))(x146))(later(()=>now(now(now(k14)(k12))(14n))(later(()=>now(k15)(14n))))))))(later(()=>now(now(k50)(x146))(later(()=>now(now(now(k14)(k12))(14n))(later(()=>now(k15)(14n))))))))(later(()=>now(k87)(101n))))(later(()=>now(now(now(now(now(k7)(k70))(later(()=>now(now(now(k30)(k12))(x146))(later(()=>now(now(now(k14)(k12))(15n))(later(()=>now(k15)(15n))))))))(later(()=>now(now(k50)(x146))(later(()=>now(now(now(k14)(k12))(15n))(later(()=>now(k15)(15n))))))))(later(()=>now(k87)(102n))))(later(()=>now(k87)(42n)))))))))))))))))))))))))))))))))); // Nat.digitChar
const k75=later(()=>x147=>x148=>x149=>x150=>field(x150,0)); // HMod.hMod
const k76=later(()=>x151=>x152=>({c:0,f:[x153=>x154=>now(now(now(now(k88)(x151))(x152))(x153))(x154)]})); // instHMod
const k77=later(()=>({c:0,f:[k89]})); // Nat.instMod
const k78=later(()=>x155=>x156=>x157=>x158=>{const m=open(now(x158));switch(m.c){case 0:return now([x155,x156,x157].reduce((f,x)=>now(f)(x),r159));case 1:return now([x155,x156,x157,m.f[0]].reduce((f,x)=>now(f)(x),r163));}return none();}); // Nat.rec
const k79=later(()=>null); // PProd
const k80=later(()=>x168=>x169=>now(now(now(now(k78)(x170=>null))(k90))(x171=>x172=>now(now(k79)(later(()=>now(x168)(x171))))(x172)))(x169)); // Nat.below
const k81=later(()=>0n); // Nat.zero
const k82=later(()=>({c:0,f:[]})); // PUnit.unit
const k83=later(()=>n=>now(n)+1n); // Nat.succ
const k84=later(()=>x173=>x174=>x175=>x176=>now(now(now(now(k78)(x173))(x175))(x177=>x178=>now(x176)(x177)))(x174)); // Nat.casesOn
const k85=later(()=>x179=>x180=>field(x180,0)); // Div.div
const k86=later(()=>a=>b=>((a,b)=>b===0n?0n:a/b)(now(a),now(b))); // Nat.div
const k87=later(()=>x181=>now(now(now(now(now(k37)(k70))(later(()=>now(k91)(x181))))(later(()=>now(now(now(now(k92)(later(()=>now(now(now(now(k93)(k12))(k94))(x181))(later(()=>now(now(now(k14)(k12))(55296n))(later(()=>now(k15)(55296n))))))))(later(()=>now(now(k10)(later(()=>now(now(now(now(k93)(k12))(k94))(later(()=>now(now(now(k14)(k12))(57343n))(later(()=>now(k15)(57343n))))))(x181))))(later(()=>now(now(now(now(k93)(k12))(k94))(x181))(later(()=>now(now(now(k14)(k12))(1114112n))(later(()=>now(k15)(1114112n))))))))))(later(()=>now(now(k95)(x181))(later(()=>now(now(now(k14)(k12))(55296n))(later(()=>now(k15)(55296n))))))))(later(()=>now(now(now(now(k17)(later(()=>now(now(now(now(k93)(k12))(k94))(later(()=>now(now(now(k14)(k12))(57343n))(later(()=>now(k15)(57343n))))))(x181))))(later(()=>now(now(now(now(k93)(k12))(k94))(x181))(later(()=>now(now(now(k14)(k12))(1114112n))(later(()=>now(k15)(1114112n))))))))(later(()=>now(now(k95)(later(()=>now(now(now(k14)(k12))(57343n))(later(()=>now(k15)(57343n))))))(x181))))(later(()=>now(now(k95)(x181))(later(()=>now(now(now(k14)(k12))(1114112n))(later(()=>now(k15)(1114112n))))))))))))(x182=>now(now(k96)(x181))(x182)))(x183=>({c:0,f:[later(()=>({c:0,f:[later(()=>now(now(now(k97)(later(()=>now(now(now(k14)(k12))(32n))(later(()=>now(k15)(32n))))))(later(()=>now(now(now(k14)(k12))(0n))(later(()=>now(k15)(0n))))))(k98))]})),k99]}))); // Char.ofNat
const k88=later(()=>x184=>x185=>field(x185,0)); // Mod.mod
const k89=later(()=>a=>b=>((a,b)=>b===0n?a:a%b)(now(a),now(b))); // Nat.mod
const k90=later(()=>null); // PUnit
const k91=later(()=>x186=>now(now(k100)(later(()=>now(now(now(now(k93)(k12))(k94))(x186))(later(()=>now(now(now(k14)(k12))(55296n))(later(()=>now(k15)(55296n))))))))(later(()=>now(now(k10)(later(()=>now(now(now(now(k93)(k12))(k94))(later(()=>now(now(now(k14)(k12))(57343n))(later(()=>now(k15)(57343n))))))(x186))))(later(()=>now(now(now(now(k93)(k12))(k94))(x186))(later(()=>now(now(now(k14)(k12))(1114112n))(later(()=>now(k15)(1114112n)))))))))); // Nat.isValidChar
const k92=later(()=>x187=>x188=>x189=>x190=>({c:0,f:[later(()=>now(now(k101)(later(()=>now(now(k25)(x187))(x189))))(later(()=>now(now(k25)(x188))(x190)))),later(()=>now(now(now(now(k102)(x187))(x188))(x189))(x190))]})); // instDecidableOr
const k93=later(()=>x191=>x192=>field(x192,0)); // LT.lt
const k94=later(()=>({c:0,f:[k103]})); // instLTNat
const k95=later(()=>a=>b=>((a,b)=>decided(a<b))(now(a),now(b))); // Nat.decLt
const k96=later(()=>x193=>x194=>({c:0,f:[later(()=>({c:0,f:[later(()=>now(now(now(k97)(later(()=>now(now(now(k14)(k12))(32n))(later(()=>now(k15)(32n))))))(x193))(later(()=>now(now(k104)(x193))(x194))))]})),x194]})); // Char.ofNatAux
const k97=later(()=>x195=>x196=>x197=>({c:0,f:[later(()=>({c:0,f:[x196,x197]}))]})); // BitVec.ofNatLT
const k98=later(()=>null); // Char.ofNat._proof_1
const k99=later(()=>null); // Char.ofNat._proof_2
const k100=later(()=>null); // Or
const k101=later(()=>x198=>x199=>now(now(now(now(k53)(x200=>now(k54)))(x199))(k1))(x198)); // Bool.or
const k102=later(()=>null); // instDecidableOr._proof_1
const k103=later(()=>x201=>x202=>now(now(k38)(later(()=>now(k83)(x201))))(x202)); // Nat.lt
const k104=later(()=>x203=>now(k105)(x203)); // Char.ofNatAux._private_1
const k105=later(()=>null); // _private.Init.Prelude.0.isValidChar_UInt32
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
