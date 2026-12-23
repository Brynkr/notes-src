// Broad genres. Song files' genre tags are far too fine to filter by ("Rap/Hip Hop",
// "Alternative Rap", "Boom Bap"…), so each is read as one or more broad genres
// ("families"): all of those are Hip-Hop. Pure (no DOM), part of the music chunk.
//
// The rules run from the specific to the general, and each takes the words it knows
// out of the text, so "trip hop" is Electronic and never gets as far as Hip-Hop.

/** The broad genres, spelled as shown. */
export const FAMILIES = [
  "Alternative", "Ambient", "Blues", "Children's", "Classical", "Country", "Electronic", "Experimental", "Folk", "Funk", "Gospel", "Hip-Hop",
  "Holiday", "Jazz", "Latin", "Metal", "Pop", "Punk", "R&B", "Reggae", "Rock", "Soundtrack", "Spoken Word", "World",
] as const;
export type Family = (typeof FAMILIES)[number];

/** Other ways to write a family's own name: the same genre, not another one. */
const SAME: Record<string, Family> = { "hip hop": "Hip-Hop", hiphop: "Hip-Hop", "r & b": "R&B", rnb: "R&B", "r'n'b": "R&B", "r’n’b": "R&B", "spoken-word": "Spoken Word", childrens: "Children's", "children’s": "Children's" };
const BY_NAME = new Map<string, Family>([...FAMILIES.map((f) => [f.toLowerCase(), f] as const), ...Object.entries(SAME)]);

/** The family this is a name of ("hip hop" → Hip-Hop); undefined for anything else, narrower genres too ("Rap"). */
export const familyNamed = (name: string): Family | undefined => BY_NAME.get(name.toLowerCase());

/** Lower case, no accents, "&" as "and", other punctuation as spaces. */
const plain = (s: string): string =>
  s
    .normalize("NFD")
    .replace(/[\p{M}'’]+/gu, "")
    .toLowerCase()
    .replace(/&|\+/g, " and ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

const RAP = "rap|hip ?hop";
const R = (families: Family[], words: string): [Family[], RegExp] => [families, new RegExp(`\\b(?:${words})\\b`, "g")];
const RULES: [Family[], RegExp][] = [
  // Words that mean something else in front of another genre: "Alternative Rap" isn't Alternative.
  R([], `(?:alternativ[eao]?|indie|hardcore|jazzy|pop|latin|country|christian|electro|industrial|comedy) (?=(?:${RAP})\\b)`),
  R([], "(?:alternativ[eao]?|indie|contemporary) (?=(?:r and b|rnb|metal|country)\\b)"),
  R([], "(?:industrial|progressive|symphonic|folk|drone|gothic|alternative) (?=metal(?:core)?\\b)"),
  R([], "(?:symphonic|gothic|industrial) (?=rock\\b)"),
  R([], "(?:progressive|psychedelic|hard|acid|soulful|ambient|dub|latin|tribal|jazz|funky|disco) (?=(?:house|trance|techno)\\b)"),
  // Names whose words belong to other genres.
  R(["R&B"], "rhythm and blues|r and b|r n b|rnb|randb|new jack swing|neo ?soul|quiet storm"),
  R(["Electronic"], "trip ?hop|(?:uk|speed|future|2 step) garage|2 step|happy hardcore|digital hardcore|hardcore techno|gabber|drill and bass|drum and bass|drum n bass|d and b|dnb|dubstep|brostep|chill ?out|down ?tempo|acid house|big beat|future bass|bass music"),
  R(["Electronic", "Hip-Hop"], "hip house"),
  R(["Electronic", "Pop"], "synth ?pop|electro ?pop|dance pop|hyperpop|indietronica"),
  R(["Electronic", "Funk"], "nu disco|italo disco|electro ?funk"),
  R(["Hip-Hop", "Rock"], "rapcore|rap rock"),
  R(["Hip-Hop"], "emo rap|g funk|boom bap|lo ?fi beats|jazz ?hop"),
  R(["Latin", "Electronic"], "baile funk|funk carioca"),
  R(["Latin", "Jazz"], "bossa ?nova"),
  R(["Latin"], "reggaeton|latin pop|regional mexican|urbano(?: latino)?"),
  R(["Jazz", "Funk"], "acid jazz"),
  R(["Punk", "Rock"], "post punk"),
  R(["Punk"], "pop punk|post hardcore"),
  R(["Alternative", "Pop"], "baroque pop|chamber pop|dream pop|bedroom pop|noise pop"),
  R(["Rock", "Pop"], "new wave|britpop"),
  R(["Rock"], "rock and roll|rock n roll|rock opera|rockabilly"),
  R(["Country", "Folk"], "americana|bluegrass"),
  R(["Classical"], "(?:modern|neo|contemporary) ?classical|neoclassical"),
  R(["World", "Pop"], "afro ?pop"),
  R(["Electronic"], "folktronica"),
  // The general words.
  R(["Hip-Hop"], `${RAP}|trap|drill|grime|crunk|gangsta|gangster|hyphy|horrorcore|turntablism|phonk|chillhop`),
  R(["R&B"], "soul|motown|doo ?wop"),
  R(["Funk"], "funk|disco|boogie|disco ?funk"),
  R(["Reggae"], "reggae|dub|ska|dancehall|ragga|rocksteady"),
  R(["Metal"], "metal|metalcore|deathcore|djent|grindcore|thrash|sludge|heavy metal"),
  R(["Punk"], "punk|hardcore|emo|screamo|riot grrrl"),
  R(["Ambient"], "ambient|ambiente|new age|drone|meditation|relaxation|sleep"),
  R(["Electronic"], "electronic|electronica|electronique|elettronica|eletronica|elektronisch|elektronische|elektro|electro|edm|idm|techno|house|trance|dance|rave|breakbeat|breaks|jungle|synthwave|vaporwave|chillwave|glitch|industrial|ebm|hardstyle|psytrance|chiptune|footwork|juke|club"),
  R(["Jazz"], "jazz|bebop|swing|big band|fusion"),
  R(["Blues"], "blues"),
  R(["Classical"], "classical|classique|clasica|classica|klassik|klassisch|baroque|romantic era|orchestral|orchestra|symphony|symphonic|chamber|opera|choral"),
  R(["Country"], "country|honky tonk"),
  R(["Folk"], "folk|folklore|singer songwriter|celtic|acoustic|traditional"),
  R(["Latin"], "latin|latina|latino|latin music|salsa|bachata|cumbia|merengue|samba|mpb|tango|sertanejo|mariachi|norteno|ranchera|flamenco|forro|corridos?"),
  R(["Alternative"], "alternative|alternativ|alternativa|alternativo|alt|indie|shoegaze|lo ?fi|slowcore"),
  R(["Rock"], "rock|grunge|psychedelic|psychedelia|prog|progressive|krautrock|aor"),
  R(["Pop"], "pop|k ?pop|j ?pop|cantopop|mandopop|europop|top 40|schlager|chanson|adult contemporary|easy listening|oldies"),
  R(["Soundtrack"], "soundtracks?|original score|film scores?|score|ost|film|movies?|cinematic|anime|video ?games?|games?|musicals?|show tunes|broadway|stage and screen|bandes? originales?"),
  R(["Gospel"], "gospel|christian|worship|religious|ccm|hymns?|spirituals?"),
  R(["Spoken Word"], "spoken word|spoken|speech|comedy|audio ?books?|podcasts?|poetry|stand up"),
  R(["Children's"], "childrens?|kids|nursery rhymes?"),
  R(["Holiday"], "holidays?|christmas|xmas"),
  R(["Experimental"], "experimental|avant ?garde|noise|musique concrete"),
  R(["World"], "world|worldbeat|afro ?beats?|highlife|african|balkan|klezmer|indian|bollywood|arabic|polynesian|pacific|maori|fado"),
];

/** Words that only say which kind or when: "Conscious Hip-Hop" is Hip-Hop, "House party" isn't Electronic. */
const KIND = new RegExp(
  "\\b(?:and|music|songs|general|the|of|old school|new school|underground|conscious|abstract|political|instrumental|vocal|east coast|west coast|southern|dirty south|classic|modern|contemporary|traditional|early|late|melodic|deep|hard|heavy|soft|smooth|cool|dark|black|death|doom|power|speed|nu|new|neo|post|math|stoner|garage|surf|glam|art|tech|minimal|progressive|roots|delta|chicago|detroit|uk|us|american|british|french|german|japanese|korean|australian|nz|new zealand|canadian|irish|scottish|african|\\d0s|\\d{4}s?)\\b",
  "g",
);

function read(text: string, whole: boolean): Family[] {
  const own = familyNamed(text.trim());
  if (own) return [own];
  let left = plain(text);
  const found = new Set<Family>();
  for (const [families, words] of RULES) {
    const next = left.replace(words, " ");
    if (next === left) continue;
    left = next;
    for (const f of families) found.add(f);
  }
  if (whole && left.replace(KIND, " ").trim()) return [];
  return FAMILIES.filter((f) => found.has(f));
}

/** Asked for every song of a library, about the same few tags. */
const memo = new Map<string, Family[]>();
function remembered(text: string, whole: boolean): Family[] {
  const key = `${whole ? "=" : "~"}${text}`;
  let f = memo.get(key);
  if (!f) {
    if (memo.size > 5000) memo.clear();
    memo.set(key, (f = read(text, whole)));
  }
  return f;
}

/** The broad genres a song file's whole genre tag speaks of ("Rap, Hip-Hop" → Hip-Hop; "Electronic / Jazz" → both); none if it says nothing known. */
export const familiesOfTag = (tag: string): readonly Family[] => remembered(tag, false);

/** The broad genres a genre the owner gave belongs to ("Rap" → Hip-Hop). Their own names stay their own: "House party" is in none. */
export const familiesOfGenre = (name: string): readonly Family[] => remembered(name, true);
