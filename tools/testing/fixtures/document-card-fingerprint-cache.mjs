export const classes = [
  "words", "cjk", "cjk-one-token", "cjk-four-tokens", "expanding", "expanding-four-tokens",
];

const words = ("acorn amber apple arrow atlas birch bloom brass brook cabin cedar circle clay cloud coast coral " +
  "delta drift dusk elm ember fern field flint frost grove harbor hazel hill iris jade lake leaf light lilac " +
  "linen maple meadow moss oak orchard pearl pine plum pond reed ridge river rose sand shale shore sky slate " +
  "snow spruce stone stream summit thorn tide trail vale violet willow wind wood").split(" ");
const fullwidth = text => Array.from(text, char => String.fromCharCode(char.charCodeAt(0) + 0xfee0)).join("");
// Fabricated patterns exercise the different historical redactors and NFKC.
const v1Shape = "crn_pat_" + "a".repeat(40);
const hostedShape = "crn_pat_" + "z".repeat(32);
const fourShapes = [
  v1Shape, hostedShape, fullwidth("crn_pat_" + "b".repeat(40)),
  fullwidth(hostedShape.replaceAll("z", "y")),
].join(" ");

export function syntheticBody(contentClass, index, units = 4000) {
  let state = (0x9e3779b9 ^ index) >>> 0;
  const next = () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state >>> 0;
  };
  const suffix = contentClass.endsWith("four-tokens") ? " " + fourShapes :
    contentClass.endsWith("one-token") ? " " + v1Shape : "";
  const length = units - suffix.length;
  let text = "";
  while (text.length < length) {
    if (contentClass === "words") text += words[next() % words.length] + " ";
    else if (contentClass.startsWith("expanding")) text += String.fromCharCode(0x3300 + next() % 88);
    else text += String.fromCharCode(0x4e00 + next() % 4096);
  }
  return text.slice(0, length) + suffix;
}

export const scope = { owner: "sample-owner", namespace: null };
export const legacyLabels = Object.freeze({
  keyIdDomain: "sample-key", legacyExactPrefix: "sample-exact:", shingleKeyPrefix: "sample-shingles:",
});

export const cardInput = body => ({
  card: { id: "sample-card", scope, origin: "manual", sourceMessage: null, sourceMemories: [], title: null, body },
  memoryStates: new Map(),
});
