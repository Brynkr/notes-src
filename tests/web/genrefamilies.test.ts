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
    // Separate genres stay separate, whatever they'd mean in one name.
    "Ambient; Techno": "Ambient+Electronic",
    "Ambient/Techno": "Ambient+Electronic",
    "Alternative/Rap": "Alternative+Hip-Hop",
    "Pop/Rap": "Hip-Hop+Pop",
    "Country; Rap": "Country+Hip-Hop",
    "Folk; Metal": "Folk+Metal",
    "Pop/Punk": "Pop+Punk",
    "Indie; R&B": "Alternative+R&B",
    "Folk, World, & Country": "Country+Folk+World",
    "Drum'n'Bass": "Electronic",
    "Drum 'n' Bass": "Electronic",
    "Rock'n'Roll": "Rock",
    "R'n'B": "R&B",
    "Rhythm 'n' Blues": "R&B",
    "Lo-Fi Hip Hop": "Hip-Hop",
    "Hip Hop Alternativo": "Hip-Hop",
    "Liquid Funk": "Electronic",
    "Dance Hall": "Reggae",
    "Boogie-Woogie": "Blues",
    "Western Swing": "Country",
    "Reggae Fusion": "Reggae",
    "Spiritual Jazz": "Jazz",
    "Vocal Jazz": "Jazz",
    "Traditional Pop": "Pop",
    "Prog Metal": "Metal",
    "Progressive Folk": "Folk",
    "Garage Rock": "Rock",
    "UK Garage": "Electronic",
    Eurodance: "Electronic",
    Darkwave: "Electronic",
    Gothic: "Rock",
    Showtunes: "Soundtrack",
    Vocal: "Pop",
    Ethnic: "World",
    Polka: "World",
    AlternRock: "Alternative+Rock",
    "Hard Bop": "Jazz",
    Urban: "Hip-Hop+R&B",
    Soca: "World",
    Banda: "Latin",
    "Banda sonora": "Soundtrack",
    Deutschrap: "Hip-Hop",
    Indierock: "Alternative+Rock",
    Punkrock: "Punk+Rock",
    Filmmusik: "Soundtrack",
    "Klassische Musik": "Classical",
    Volksmusik: "Folk",
    Hörbuch: "Spoken Word",
    Weihnachtslieder: "Holiday",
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
  // A made-up name with a genre in it is in that genre; one that only shares a word isn't.
  assert.equal(genre("Kiwi hip hop"), "Hip-Hop");
  assert.equal(genre("Sad rap songs"), "Hip-Hop");
  assert.equal(genre("Aussie rock"), "Rock");
  assert.equal(genre("Liquid DnB"), "Electronic");
  for (const own of ["Open house", "My kids", "House party", "Night music", "Kids' road trip", "Gym", "Rock climbing", "music"]) assert.equal(genre(own), "", own);
});
