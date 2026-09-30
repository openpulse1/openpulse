// Versioned execution windows allow a reviewed source repair to run without
// deleting the previous catalog's execution records.
export const YOUTUBE_CATALOG_VERSION = 2;

export const YOUTUBE_CHANNELS = [
  { handle: "@sabcdigitalnews", name: "SABC News", tier: 1 },
  { handle: "@encanews", name: "eNCA", tier: 1 },
  { handle: "@newzroomafrika405", name: "Newzroom Afrika", tier: 1 },
  { handle: "@News24Video", name: "News24", tier: 1 },
  { handle: "@DailyMaverickSA", name: "Daily Maverick", tier: 1 },
  { handle: "@ParliamentofRSA", name: "Parliament of SA", tier: 1 },
  { handle: "@EyewitnessNewsZA", name: "EWN", tier: 1 },
  { handle: "@TimesLIVEVideo", name: "TimesLive", tier: 1 },
  { handle: "@IECSouthAfrica", name: "IEC South Africa", tier: 1 },
  { handle: "@POWERFM987", name: "Power FM", tier: 1 },
  { handle: "@radio702", name: "Radio 702", tier: 1 },
  { handle: "@IOL_News", name: "IOL News", tier: 1 },
  { handle: "@SABCSAFM", name: "SABC SAfm", tier: 1 },
  { handle: "@SowetanWeb", name: "Sowetan", tier: 2 },
  { handle: "@BizNewsTV", name: "BizNews", tier: 2 },
  { handle: "@CapeTalk567", name: "Cape Talk", tier: 2 },
  { handle: "@TruthReportNewsOfficial", name: "Truth Report", tier: 2 },
  { handle: "@mdntvlive", name: "MDN TV", tier: 2 },
  { handle: "@newslivesa", name: "News Live SA", tier: 2 },
  { handle: "@sonacoza", name: "Sona", tier: 2 },
  { handle: "@_SMWX", name: "SMWX", tier: 2 },
  { handle: "@MightiJamieTV", name: "Mighti Jamie", tier: 2 },
  {
    handle: "@InsideScoop-ZA", name: "Inside Scoop ZA", tier: 2,
    channelId: "UCL3C5MTf-DliEmxdu26Vffw", held: true,
    holdReason: "Official channel ID and handle unavailable", verifiedAt: "2026-09-30",
  },
  { handle: "@PalatablePolitics", name: "Palatable Politics", tier: 2 },
  { handle: "@ThePenuelShow", name: "The Penuel Show", tier: 2 },
  { handle: "@threebeaniesnetwork", name: "Three Beanies", tier: 2 },
  { handle: "@CoolBuzzT.V", name: "Cool Buzz TV", tier: 2 },
  { handle: "@mooshtaffa", name: "Mooshtaffa", tier: 2 },
  { handle: "@PodcastPartysa", name: "Podcast Party SA", tier: 2 },
];

/** Apply the original catalog index before excluding a held source. */
export function channelsForShard(shard: number, shards: number) {
  return YOUTUBE_CHANNELS.filter((channel, index) => index % shards === shard && !channel.held);
}
