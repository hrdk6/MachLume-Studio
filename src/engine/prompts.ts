/**
 * Fixed prompt text per length bucket, so every device runs exactly the same input.
 * The bucket is nominal (English words ≈ 0.75 tokens); the engine's own prompt_tokens, which also
 * include the chat template, is what gets reported and fed to the prediction.
 * The passage is original text written for this project.
 */
const PASSAGE = `A river survey team spent a season walking the length of a small mountain stream, from the spring where it rose
among ferns to the estuary where it met the sea. Each morning they measured the width of the channel, the depth at
three points, the temperature of the water and the speed of the current, timing an orange float over a marked stretch
of ten metres. In the upper reaches the water ran clear and cold over granite, and the float raced ahead of the stopwatch.
Lower down the valley widened, the bed turned to gravel and then to silt, and the current slowed until the float drifted
in lazy circles near the banks. The team noticed that the same volume of water could look completely different depending
on the shape of the channel: narrow and fast in one place, broad and almost still in another. Farmers along the middle
section told them that the stream had moved its course twice in living memory, once after a winter flood and once after
a dam upstream was removed. Old maps confirmed it. The survey also counted birds, insects and fish at fixed points, and
the counts rose sharply wherever fallen trees created pools and shade. By the end of the season the notebooks held more
than four thousand measurements. Turning them into a picture of the stream meant deciding which numbers to trust,
which to repeat, and which differences were real rather than the result of a tired hand on the stopwatch.`;

const WORDS = PASSAGE.replace(/\s+/g, " ").trim().split(" ");

export const PROMPT_BUCKETS = [32, 128, 512] as const;

/** Text of roughly `tokens` tokens: whole words of the passage, repeated if needed, then an instruction. */
export function promptFor(tokens: number): string {
  const instruction = "Summarize the notes above in plain language.";
  const words = Math.max(8, Math.round(tokens * 0.72) - 12);
  const out: string[] = [];
  for (let i = 0; i < words; i++) out.push(WORDS[i % WORDS.length]!);
  return `${out.join(" ")}\n\n${instruction}`;
}
