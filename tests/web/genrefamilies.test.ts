import assert from "node:assert/strict";
import { test } from "node:test";
import { FAMILIES, familiesOfGenre, familiesOfTag, familyNamed } from "../../web/ui/genrefamilies.ts";

const tag = (t: string) => familiesOfTag(t).join("+");
const genre = (t: string) => familiesOfGenre(t).join("+");

test("every family is only itself, however its name is written", () => {
  for (const f of FAMILIES) {
    assert.equal(tag(f), f);
    assert.equal(genre(f), f);
  }
  assert.equal(familyNamed("hip hop"), "Hip-Hop");
  assert.equal(familyNamed("HipHop"), "Hip-Hop");
  assert.equal(familyNamed("rnb"), "R&B");
  assert.equal(familyNamed("Rap"), undefined, "narrower: in Hip-Hop, but not a name for it");
});

test("tags as files have them: all kinds of rap are Hip-Hop, and only that", () => {
  for (const t of ["Hip-Hop", "Rap/Hip Hop", "Rap", "Hip Hop Rap", "Hip-Hop/Rap", "Rap, Hip-Hop", "Alternative Rap", "Hardcore Hip-Hop", "Boom Bap", "Trap", "UK Drill", "G-Funk", "Emo Rap", "Pop Rap", "Jazzy Hip Hop"]) assert.equal(tag(t), "Hip-Hop", t);
});

test("tags of several genres, other languages and names made of other genres' words", () => {
  const want: Record<string, string> = {
    "Electronic / Hip-Hop / Jazz": "Electronic+Hip-Hop+Jazz",
    "Instrumental / Jazz": "Jazz",
    "Alternativa e indie": "Alternative",
    "Alternative Rock": "Alternative+Rock",
    "Trip-Hop": "Electronic",
    "Rhythm & Blues": "R&B",
    "R&B/Soul": "R&B",
    "Drum & Bass": "Electronic",
    "Dub Techno": "Electronic",
    Dubstep: "Electronic",
    Reggaeton: "Latin",
    Dub: "Reggae",
    "Classic Rock": "Rock",
    "Modern Classical": "Classical",
    "Progressive House": "Electronic",
    "Progressive Rock": "Rock",
    "Industrial Metal": "Metal",
    "Symphonic Metal": "Metal",
    "Heavy Metal": "Metal",
    "Pop Punk": "Punk",
    "Punk Rock": "Punk+Rock",
    "Blues Rock": "Blues+Rock",
    "Indie Folk": "Alternative+Folk",
    "Singer/Songwriter": "Folk",
    "Dark Ambient": "Ambient",
    "Ambient Electronic": "Ambient+Electronic",
    Synthpop: "Electronic+Pop",
    "K-Pop": "Pop",
    "Música Clásica": "Classical",
    "Video Game Music": "Soundtrack",
    Electro: "Electronic",
    Unknown: "",
    Other: "",
    "": "",
  };
  for (const [t, f] of Object.entries(want)) assert.equal(tag(t), f, t);
});

test("genres the owner gives: narrower ones are in their family, their own names in none", () => {
  assert.equal(genre("Rap"), "Hip-Hop");
  assert.equal(genre("Conscious Hip-Hop"), "Hip-Hop");
  assert.equal(genre("90s rap"), "Hip-Hop");
  assert.equal(genre("Soul"), "R&B");
  assert.equal(genre("Deep House"), "Electronic");
  for (const own of ["House party", "Night music", "Kids' road trip", "Gym", "Rock climbing", "music"]) assert.equal(genre(own), "", own);
});
