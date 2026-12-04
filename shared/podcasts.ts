// Shared by the podcast player's server side and page.

/** Apple's podcast genres (the directory's categories). */
export const GENRES: { id: number; name: string }[] = [
  { id: 1301, name: "Arts" },
  { id: 1321, name: "Business" },
  { id: 1303, name: "Comedy" },
  { id: 1304, name: "Education" },
  { id: 1483, name: "Fiction" },
  { id: 1511, name: "Government" },
  { id: 1512, name: "Health & Fitness" },
  { id: 1487, name: "History" },
  { id: 1305, name: "Kids & Family" },
  { id: 1502, name: "Leisure" },
  { id: 1310, name: "Music" },
  { id: 1489, name: "News" },
  { id: 1314, name: "Religion & Spirituality" },
  { id: 1533, name: "Science" },
  { id: 1324, name: "Society & Culture" },
  { id: 1545, name: "Sports" },
  { id: 1318, name: "Technology" },
  { id: 1488, name: "True Crime" },
  { id: 1309, name: "TV & Film" },
];

/** The directory's countries offered for charts and search (two letters, as Apple uses them). */
export const COUNTRIES: [string, string][] = [
  ["au", "Australia"], ["br", "Brazil"], ["ca", "Canada"], ["de", "Germany"], ["es", "Spain"], ["fr", "France"], ["gb", "United Kingdom"], ["ie", "Ireland"],
  ["in", "India"], ["it", "Italy"], ["jp", "Japan"], ["mx", "Mexico"], ["nl", "Netherlands"], ["nz", "New Zealand"], ["se", "Sweden"], ["sg", "Singapore"],
  ["us", "United States"], ["za", "South Africa"],
];
