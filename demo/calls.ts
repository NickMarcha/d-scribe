// Made-up calls for the demo. The first two have audio (text to speech, one track for you and one
// for the others); their line times come from whisper, snapped to the pauses.
import { recordingPath, type SessionState } from "../src/__tests__/fakeBackend";

export const ME = "leah1";
const NAMES: Record<string, string> = {
  leah1: "Leah",
  sam1: "Sam",
  jonas3: "Jonas",
  maria1: "Maria",
  ola2: "Ola",
  sofie2: "Sofie",
  lars1: "Lars",
};
export const people = Object.fromEntries(
  Object.entries(NAMES).map(([id, name]) => [id, { username: name.toLowerCase(), global_name: name, you: id === ME }]),
);

type Line = [speaker: string, start: number, end: number, text: string];

interface Call {
  /** Days ago, and the time of day. */
  when: [days: number, hour: number, minute: number];
  title?: string;
  server?: string;
  channel?: string;
  lines: Line[];
  extra?: Partial<SessionState>;
}

const pad = (n: number) => String(n).padStart(2, "0");

export const participants = (ids: string[]) =>
  Object.fromEntries(ids.map((id) => [id, { username: people[id].username, global_name: people[id].global_name }]));

function recording({ when: [days, hour, minute], title, server, channel, lines, extra }: Call): [string, SessionState] {
  const at = new Date();
  at.setDate(at.getDate() - days);
  at.setHours(hour, minute, 0, 0);
  // Early in the day, today's call would still be to come.
  if (at.getTime() > Date.now()) at.setTime(Date.now() - 30 * 60_000);
  const ids = [...new Set(lines.map(([id]) => id))];
  const place = server ? `${server} - ${channel}` : `Call with ${NAMES[ids.find((id) => id !== ME)!]}`;
  const name = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}.${pad(at.getMinutes())} ${place}`;
  return [
    recordingPath(name),
    {
      session_id: name,
      created_at: Math.floor(at.getTime() / 1000),
      title: title ?? null,
      guild_name: server ?? null,
      // Not a Discord id, so the app shows no server icon instead of looking for one.
      guild_id: server ? `demo:${server}` : null,
      channel_name: channel ?? null,
      channel_id: `demo:${place}`,
      channel_type: server ? 2 : 1,
      self_user_id: ME,
      participants: participants(ids),
      segments: lines.map(([user_id, start_ms, end_ms]) => ({ start_ms, end_ms, user_id, speaker_name: NAMES[user_id] })),
      transcript_texts: lines.map(([, , , text]) => text),
      audio_paths: { loopback: null, microphone: null },
      ai_outputs: [],
      ...extra,
    },
  ];
}

const SPRINT_LINES: Line[] = [
  ["leah1", 20, 4270, "Okay, let's start. The main thing today is the release next week and what we cut."],
  ["sam1", 5060, 8670, "I think the export can wait. Nobody has asked for Word files yet."],
  ["jonas3", 8810, 13520, "Agreed. But search has to be in, that's what people keep asking for."],
  ["leah1", 13860, 17290, "Search is mostly done. I need a day to make it fast on long recordings."],
  ["leah1", 17620, 20150, "Maybe two, if the old recordings need converting."],
  ["sam1", 20330, 24530, "What about the onboarding? New users get stuck on the Discord step."],
  ["leah1", 24900, 30070, "Yes. I want a short checklist on the first screen: connect Discord, pick a language, record a test call."],
  ["jonas3", 30370, 34680, "Can we test that with someone who hasn't seen the app?"],
  ["sam1", 34900, 38110, "My brother can try it on Thursday. He'll find every problem."],
  ["jonas3", 38250, 40620, "He found three bugs in my bike app in ten minutes."],
  ["leah1", 41040, 46550, "Perfect. So, search and onboarding are in, and export moves to the next release."],
  ["jonas3", 46990, 50460, "I'll write the release notes when the build is ready. Friday?"],
  ["sam1", 50700, 52180, "Friday works for me."],
  ["leah1", 52260, 55950, "Great. Thanks, both. Same time next week."],
];

const TRIP_LINES: Line[] = [
  ["sam1", 100, 2730, "Hey, did you get the train tickets for Bergen?"],
  ["leah1", 2860, 6100, "Not yet. The prices went up again, so I wanted to check with you first."],
  ["sam1", 6600, 7540, "How much are they now?"],
  ["leah1", 7600, 11430, "About nine hundred kroner each, if we take the early train on Saturday."],
  ["sam1", 11770, 14770, "That's fine. The later one gets in too late for the hike anyway."],
  ["leah1", 14920, 18110, "Okay, I'll book the early one. Can you sort out where we stay?"],
  ["sam1", 18410, 22430, "Yes. My cousin has a flat near the fish market, I'll ask her tonight."],
  ["leah1", 23000, 25120, "Perfect. And bring a rain jacket. It's Bergen."],
  ["sam1", 25950, 28770, "Ha, always. I'll message you when I hear from her."],
  ["leah1", 28990, 30150, "Sounds good. Talk later."],
];

const audio = (name: string) => ({ audio_paths: { loopback: `${name}-others.mp3`, microphone: `${name}-you.mp3` } });

const sprint = recording({
  when: [0, 9, 2],
  title: "Sprint planning",
  server: "Studio Nord",
  channel: "Meetings",
  lines: SPRINT_LINES,
  extra: {
    ...audio("sprint"),
    ai_outputs: [
      {
        prompt_name: "Summary",
        created_at: Math.floor(Date.now() / 1000) - 600,
        output:
          "The team planned next week's release. Search and a first-run checklist are in, and Word export moves to the next release. Sam's brother tests the onboarding on Thursday, and Jonas writes the release notes for Friday.",
      },
    ],
  },
});

const trip = recording({
  when: [1, 19, 34],
  lines: TRIP_LINES,
  extra: { ...audio("sam"), transcript_texts: TRIP_LINES.map(() => "") },
});

const bookClub = recording({
  when: [1, 18, 0],
  title: "Book club: The Wall",
  server: "Book club",
  channel: "Voice",
  lines: [
    ["maria1", 2000, 9000, "Did everyone finish it this time?"],
    ["ola2", 9600, 17000, "I did. The part where she's out on the pasture all summer was my favourite."],
    ["leah1", 18000, 31000, "Mine too. I liked that nothing really happens and I still couldn't put it down."],
    ["maria1", 33000, 47000, "I kept waiting for someone to explain the wall. Then I stopped caring about it, which I think is the point."],
    ["sofie2", 128000, 139000, "Sorry I'm late, the bus never came. What did I miss?"],
    ["ola2", 140000, 146000, "We agree it's good. So, a short meeting."],
    ["sofie2", 147000, 160000, "Then I'll be difficult. I thought the ending came out of nowhere."],
    ["leah1", 161500, 176000, "She warns you about it on the first pages, though. I went back and checked."],
    ["maria1", 178000, 190000, "What's next? I'd like something shorter, with fewer cows."],
    ["ola2", 191000, 203000, "I'll suggest three and we vote before Sunday."],
  ],
  extra: { events: [{ at_ms: 126000, user_id: "sofie2", kind: "join" }], audio_removed: true },
});

const interview = recording({
  when: [4, 13, 15],
  title: "Interview with Lars",
  lines: [
    ["leah1", 1500, 9000, "Thanks for doing this. Can you start with how you take notes in a meeting today?"],
    ["lars1", 10000, 24000, "Badly. I write down the first ten minutes, then I start talking and the notes stop."],
    ["leah1", 25000, 30000, "And afterwards, how do you find out what you agreed on?"],
    ["lars1", 31000, 46000, "I search the chat, and if it isn't there I ask Maria, because Maria remembers everything."],
    ["leah1", 47000, 53000, "What happens when Maria wasn't in the meeting?"],
    ["lars1", 54000, 62000, "Then we have the meeting again."],
    ["leah1", 63500, 71000, "If you had a transcript, what would you look for first?"],
    ["lars1", 72000, 88000, "Dates. Who said they'd do what, and by when. I wouldn't read the whole thing, I'd search for my own name."],
  ],
  extra: { audio_removed: true },
});

const retro = recording({
  when: [7, 9, 0],
  title: "Retro",
  server: "Studio Nord",
  channel: "Meetings",
  lines: [
    ["jonas3", 1000, 9000, "What went well: the release went out on the day we said it would."],
    ["sam1", 10000, 17000, "First time this year. Write that down."],
    ["leah1", 18000, 30000, "What went less well: we tested search on Thursday night, and that was too late."],
    ["jonas3", 31000, 41000, "Next time we freeze on Wednesday and nobody touches search after that."],
    ["sam1", 42000, 47000, "I'll put it in the calendar."],
  ],
  extra: { audio_removed: true },
});

export const SPRINT = sprint[0];
export const projects = Object.fromEntries([sprint, trip, bookClub, interview, retro]);
export const saved = { [sprint[0]]: true, [bookClub[0]]: true };

/** What a transcription of a recording returns. */
export const transcripts: Record<string, string[]> = {
  [sprint[0]]: SPRINT_LINES.map(([, , , t]) => t),
  [trip[0]]: TRIP_LINES.map(([, , , t]) => t),
};

/** The call you're in, for when a visitor clicks Start recording: who talks, for how long, what they say. */
export const LIVE_CALL = {
  guild_id: "demo:Studio Nord",
  guild_name: "Studio Nord",
  channel_id: "demo:Studio Nord - Meetings",
  channel_name: "Meetings",
  channel_type: 2,
  self_user_id: ME,
  participants: participants(["leah1", "sam1", "jonas3"]),
};
export const LIVE_LINES: [speaker: string, ms: number, text: string][] = [
  ["sam1", 2200, "Is this being recorded?"],
  ["leah1", 2600, "Yes, I just started it. Is that okay with everyone?"],
  ["jonas3", 1500, "Fine by me."],
  ["sam1", 2900, "Sure. Then I'll finally sound organised in the notes."],
  ["leah1", 3000, "So, my brother tried the new checklist yesterday."],
  ["jonas3", 1600, "How many bugs?"],
  ["leah1", 2800, "Four. Three of them were the same one."],
  ["sam1", 2600, "I can fix that before lunch."],
  ["jonas3", 3000, "Then we can still release on Friday, like we said."],
  ["leah1", 2200, "Good. That's everything from me."],
];

const AI_ANSWERS: { about: string; prompts: Record<string, string> }[] = [
  {
    about: "train tickets for Bergen",
    prompts: {
      summary: "Leah and Sam planned a trip to Bergen. They take the early train on Saturday, about 900 kroner each, so they make the hike. Sam asks his cousin about staying in her flat near the fish market.",
      actions: "- Leah: book two tickets for the early train on Saturday\n- Sam: ask his cousin about the flat tonight, then message Leah\n- Both: pack a rain jacket",
    },
  },
  {
    about: "I think the export can wait",
    prompts: {
      summary: "The team planned next week's release. Search and a first-run checklist are in, and Word export moves to the next release. Sam's brother tests the onboarding on Thursday, and Jonas writes the release notes for Friday.",
      actions: "- Leah: finish search and make it fast on long recordings (1 to 2 days)\n- Leah: first-run checklist (connect Discord, pick a language, test call)\n- Sam: ask his brother to test on Thursday\n- Jonas: release notes by Friday",
    },
  },
];

/** A ready-made answer for the calls that have one, else a line saying what the app would do. */
export function aiAnswer(input: string) {
  const call = AI_ANSWERS.find((a) => input.includes(a.about));
  if (!call) return "This is a demo, so no AI ran. In the app, the AI tool you chose in Settings gets the transcript and its answer shows here.";
  return /^List every task|action items/i.test(input.split("\n")[0]) ? call.prompts.actions : call.prompts.summary;
}
