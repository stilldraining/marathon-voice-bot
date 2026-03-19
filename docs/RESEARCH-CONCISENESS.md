# Voice Conciseness Research Brief
**Topic:** Making Relay give short, actionable answers instead of verbose ones  
**Bot:** Relay — Discord voice bot, OpenAI Realtime API (gpt-realtime), Marathon game knowledge  
**Researched:** 2026-03-19

---

## TL;DR — What Actually Works

1. **Concrete good/bad examples in the system prompt are the strongest lever.** "Be concise" is weak because it's vague. Showing the exact format you want ("Seven." vs a paragraph about shells) gives the model something to pattern-match against. The realtime model is explicitly documented to "strongly follow sample phrases."

2. **Your SYSTEM-PROMPT-V2.md is on the right track — but needs one structural change.** The good/bad examples section is the best part. The rule list could be tightened. See the specific revisions below.

3. **`max_response_output_tokens` WILL cut off mid-sentence.** Don't use it as a primary brevity mechanism. Use it as an emergency cap only (set to ~200 for voice, not 150).

4. **The RAG architecture is a bigger problem than the prompt.** Wiki-style chunks trained the model to paraphrase prose — you're fighting the content format. Pre-processing chunks into Q&A pairs is the highest-ROI architectural change.

5. **The verbosity problem is partly structural:** RLHF-trained models are rewarded for long, helpful-looking responses. This is hard to fight with "be concise." Fight it with role + constraint + example, not just rules.

---

## 1. Prompt Engineering for Brevity

### Why "Be Concise" Doesn't Work

LLMs are trained via RLHF where human raters consistently rate longer, more thorough-looking responses as "more helpful." The reward model has learned that length signals quality. Saying "be concise" creates a direct conflict with this deeply embedded bias — and the trained behavior usually wins.

**What works instead:**

| Technique | Why It Works |
|-----------|-------------|
| Concrete examples (show, don't tell) | Model mirrors format directly. The gpt-realtime docs explicitly say it "strongly follows sample phrases." |
| Explicit response format | "One sentence, then stop" is more concrete than "be brief" |
| Role constraint | Defining the role as "lookup tool, not explainer" changes what the model thinks success looks like |
| Negative examples (bad answers) | Shows what to avoid as clearly as what to do — forces the model to recognize and reject the verbose pattern |
| ALL CAPS for key rules | Documented by OpenAI to improve instruction following in realtime models |
| Token-counting instructions | "Answer in under 15 words for factual questions" is more specific than "be concise" |

### What Makes Models MORE Verbose (Anti-Patterns)

Avoid these in your system prompt — they actively trigger longer responses:

- `"Be helpful and thorough"` — "thorough" is a length signal
- `"Provide complete answers"` — "complete" implies covering all angles
- `"Explain your reasoning"` — generates justification text
- `"Make sure to cover..."` — implies exhaustive coverage required
- `"I'm happy to help with that"` / `"Great question"` — sycophantic openers train the model to produce similar openers
- Asking the model to ask clarifying questions — creates back-and-forth that adds length
- Long, paragraph-style system prompts — ironically, verbose instructions can train verbose responses. The OpenAI realtime docs confirm **bullets outperform paragraphs** for instruction following.

### Specific Prompt Patterns That Work

**Pattern 1: Role as tool, not assistant**
```
You are a lookup tool. You return facts, not explanations.
```
This reframes the model's self-concept. A "tool" returns data; an "assistant" explains and helps.

**Pattern 2: Explicit format constraint with example**
```
ANSWER FORMAT: One direct sentence for factual questions. 
Example: "Seven." not "There are seven shells in Marathon, each with unique..."
```

**Pattern 3: Explicit stop instruction**
```
After giving the direct answer, STOP. Do not add context, caveats, or follow-up offers.
```

**Pattern 4: Token count instruction**
```
Factual questions: answer in 20 words or fewer.
Explanation questions (how/why): answer in 2-3 sentences maximum.
```

**Pattern 5: The "sportscaster" role**  
Production voice assistants use role-constraint to force brevity. Alexa's VUI guidelines describe this as matching the rhythm of a sportscaster calling a play — fast, specific, factual, no editorialising. Framing the bot as a "game commentator" or "lookup terminal" rather than a "helpful assistant" reliably shortens responses.

**Pattern 6: CAPS emphasis on critical rules** (documented OpenAI realtime best practice)
```
NEVER start with preamble. NEVER offer to elaborate. NEVER give opinions.
```

### OpenAI Realtime API Specifics

From the official [Realtime Prompting Guide](https://cookbook.openai.com/examples/realtime_prompting_guide) (Feb 2026):

- **Bullets outperform paragraphs** — the model follows short bulleted instructions better than prose
- **Sample phrases are the strongest signal** — the model closely follows example phrases in the prompt
- **Capitalized key rules** help important instructions stand out
- **`## Length: 2–3 sentences per turn`** is the recommended pattern in OpenAI's own example prompt
- **`## Tone: Warm, concise, confident, never fawning`** — "never fawning" directly addresses the "great question!" problem
- **`## Variety`** section prevents robotic repetition of opener phrases

OpenAI's official example personality/tone section for a customer service bot:
```
# Personality & Tone
## Personality
Friendly, calm, expert.

## Tone
Warm, concise, confident, never fawning.

## Length
2–3 sentences per turn.

## Variety
Do not repeat the same sentence twice. Vary your responses.
```

This is a strong template. For Relay, adapt to:
```
## Length
One direct sentence for factual questions. 
Two sentences maximum for explanation questions.
```

---

## 2. `max_response_output_tokens` — What Actually Happens

**The short answer: it cuts off mid-sentence.** This is confirmed by the OpenAI community and GitHub discussions. The model stops generating at the token limit regardless of sentence completion.

For audio output, this means the bot will be mid-word or mid-sentence when the token limit is hit — audibly jarring. **Do not use this as your primary brevity mechanism.**

**The right use:** Set it as an upper bound safety net, not the primary control.

```typescript
session: {
  max_response_output_tokens: 200,  // Emergency cap only
  // Prompt handles primary brevity
}
```

200 tokens gives ~150 words of spoken audio — that's about 45-60 seconds at normal speaking pace. Comfortable ceiling that prevents runaway responses without risking mid-sentence cutoff in normal usage.

**Why 200 and not 150:** The SYSTEM-PROMPT-V2.md suggests 150. At 150 tokens, a 3-sentence answer to a complex question could hit the limit mid-sentence. 200 gives enough headroom that the limit only triggers on genuinely over-long responses.

---

## 3. Progressive Disclosure for Voice

### The Headline-First Pattern

The inverted pyramid — answer first, detail second — is the established pattern for voice. Production voice assistants (Google Assistant, Alexa, Siri) all use this:

> **Answer → Qualifier (if needed) → Stop**

Google's Voice Design principles state: *"Be brief, be relevant. Keep messages short and relevant. Let users take their turn. Don't go into heavy-handed details until or unless the user will clearly benefit."*

For Relay, this means:
- "Seven." (factual, stop)
- "Greenhouse, Cargo Bay, and Reactor." (list, stop)
- "WSTR with Stack Overflow mod." (recommendation, stop)

Only if asked "why" or "tell me more" does detail follow.

### Implementing Progressive Disclosure in the Prompt

The key technique is **explicit stop instruction tied to the answer format**:

```
RULES:
- Answer the question directly.
- STOP after the direct answer.
- Do NOT offer to elaborate. Do NOT ask "want to know more?"
- If the user wants more detail, they will ask. Trust the user to follow up.
```

The "would you like to know more?" pattern adds 3-5 seconds of audio per exchange and actively prevents natural follow-up (because the user must wait for the offer before asking). IBM's conversational design guidelines explicitly call this out: progressive disclosure means revealing information in layers *when the user requests it*, not pre-emptively offering it.

### Voice UI Design Principles from Production Systems

From Alexa, Google, Apple, and Microsoft's own published VUI guidelines:

- **Alexa:** "Be brief. Use brevity, arrangement, and pacing when listing options."
- **Google:** "Keep it short. Respect users' time. Get to the point and get out of the way." / "Take turns. Just asked a question? Stop talking."  
- **Apple/Siri:** "Respond quickly and minimize interaction. Take people directly to content."
- **IBM:** "Minimization. Strive to minimize details for the user without sacrificing understandability. Progressive disclosure — provide next steps sequentially."
- **Microsoft/Cortana:** "Tasks should feel quick and easy. Keep tasks glanceable."

All of these resolve to the same principle: **give the minimum that answers the question, and stop.**

---

## 4. RAG Response Quality for Voice

### The Root Problem

Wiki content is prose — it describes things in flowing sentences designed to be read, not listened to. When your RAG chunk looks like this:

> *"Salvage is a key resource in Marathon that can be found throughout the various zones of each map. Players looking to farm salvage should focus on areas with high industrial density, as these zones tend to contain more resource spawn points..."*

...the model is going to summarise it in the same prose style, because that's the pattern in the retrieved text.

### Fix 1: Pre-Process Chunks into Q&A Format (Highest ROI)

Convert wiki prose into structured Q&A before embedding. Each chunk becomes:

```
Q: Where does salvage spawn on Perimeter?
A: Greenhouse zone, Cargo Bay, and Reactor warehouses.

Q: What is salvage used for in Marathon?
A: Crafting mods and upgrading weapons. Also used in several faction quests.
```

The model is now extracting a pre-formatted answer rather than paraphrasing prose. The answer format in the chunk directly shapes the answer format in the response.

**Implementation:** Run your wiki chunks through GPT-4o-mini at scrape time to generate Q&A pairs. Cost is trivial at wiki scale. Store the Q&A format in a separate column alongside the raw chunk. Embed the Q (question) for retrieval and inject the A (answer) as context.

**Expected improvement:** This single change will likely reduce verbosity from RAG results more than any prompt change.

### Fix 2: Explicit RAG Context Instructions in System Prompt

Add a dedicated section for how to use retrieved context:

```
# Using Knowledge Base Results

When the search_game_knowledge tool returns results:
- Extract ONLY the specific facts that answer the question asked.
- Do not summarise the full chunk. Do not paraphrase surrounding context.
- If the result contains specific names, numbers, or locations — use those exact names/numbers/locations.
- If the result does not contain a specific answer, say "I don't have a specific answer for that."

EXAMPLE:
Question: "Where does salvage spawn on Perimeter?"
Knowledge base returns: "[...long chunk about Perimeter map resources...]"
CORRECT: "Greenhouse zone, Cargo Bay, and Reactor warehouses."
WRONG: "Salvage tends to spawn in industrial areas on Perimeter, particularly in zones with heavy development."
```

### Fix 3: Reduce Top-K Chunks

If you're currently passing top-5 chunks, reduce to top-2 or top-3. More chunks = more text for the model to feel obligated to synthesise. With tightly scoped Q&A chunks, top-2 is usually sufficient and reduces the risk of the model pulling in tangential context.

### Fix 4: Tag Chunks with Answer Type

During pre-processing, tag each chunk with an answer type:
- `type: factual` — single fact, number, name
- `type: list` — enumerable items
- `type: explanation` — how/why content
- `type: location` — map zone, spawn point

Inject this tag into the context and add a corresponding rule:
```
If context type is "factual" or "location": answer in one sentence.
If context type is "list": give the list items and stop.
If context type is "explanation": answer in 2 sentences maximum.
```

---

## 5. Assessment of SYSTEM-PROMPT-V2.md

The draft prompt at `docs/SYSTEM-PROMPT-V2.md` (in the marathon-voice-bot project) is **solid and mostly on the right track**. The good/bad examples are the strongest element. Here's the specific critique and improvement:

### What's Working Well

- ✅ `SHORTEST USEFUL ANSWER` as rule #1 — good framing
- ✅ Explicit ban on preamble and opinions — addresses root causes
- ✅ Concrete good/bad examples — this is the single most effective element, per both documented OpenAI guidance and practice
- ✅ Specific RAG instruction: "Extract the specific facts that answer the question"
- ✅ "LET THE USER LEAD" / don't offer to elaborate — eliminates the "would you like more?" tax

### What Needs Improvement

**Issue 1: Rule list is still prose-y.** The rules are currently full sentences with explanations. The OpenAI realtime docs are explicit: bullets outperform paragraphs. The explanations after each rule dilute the instruction.

**Issue 2: Missing CAPS emphasis.** Key prohibitions need to be capitalised to increase adherence: `NEVER`, `ALWAYS`, `DO NOT`.

**Issue 3: Missing the role/identity framing.** The prompt opens with "You are Relay, a voice assistant..." — "voice assistant" implies helpful explainer. Reframe:

```
You are Relay, a real-time game lookup tool for Marathon (Bungie, 2026). 
You return facts. You do not explain, elaborate, or editorialise unless asked.
```

**Issue 4: Missing the Length section.** Per OpenAI's recommended structure, a `## Length` rule is a separate, prominent section — not buried in a rule list.

**Issue 5: Tool preamble is absent.** The OpenAI realtime guide recommends a short spoken acknowledgement before tool calls. Without it, there's a dead period of silence during RAG retrieval. Add:

```
# Tools
Before calling search_game_knowledge or search_live_info, say one short line like 
"Checking that." or "One sec." Then call the tool immediately.
```

### Revised Prompt Structure

```
You are Relay, a real-time game lookup tool for Marathon (Bungie, 2026). 
You return specific facts. You do not explain, elaborate, or offer opinions unless directly asked.

# Personality & Tone
## Tone
Direct, calm, confident. Never fawning.

## Length
- Factual questions: one sentence or less.
- List questions: name the items, stop.
- Explanation questions (how/why): two sentences maximum.

## Variety
Do not start two consecutive responses the same way.

# Rules
- NEVER start with preamble ("So,", "Well,", "Great question,", "In Marathon,")
- NEVER offer opinions ("great choice", "I'd recommend", "that's a good one")
- NEVER offer to elaborate. If the user wants more, they will ask.
- ALWAYS give specific names, numbers, locations — not vague descriptions
- ONE topic per answer. Do not add related information that wasn't asked for.

# Using Knowledge Base Results
When search_game_knowledge returns context:
- Extract ONLY the facts that answer the specific question.
- Use the exact names, zones, and numbers from the context.
- Do not summarise the full chunk. Do not add surrounding context.

# Tools
Before any tool call, say one short line: "Checking that." or "One sec." 
Then call the tool immediately.

# Examples

GOOD:
User: "How many shells are there?"
Relay: "Seven."

User: "List them."
Relay: "Destroyer, Vandal, Recon, Assassin, Triage, Thief, and Rook."

User: "Where does salvage spawn on Perimeter?"
Relay: "Greenhouse zone, Cargo Bay, and the Reactor warehouses."

User: "What's the best shotgun?"
Relay: "WSTR with the Stack Overflow mod."

BAD (never do this):
User: "How many shells are there?"
Relay: "Great question! In Marathon, shells are the playable character types...
there are seven available, each with unique abilities and playstyles..."
```

---

## 6. Architecture Changes for Long-Term Quality

In priority order:

### Priority 1: Pre-process RAG chunks into Q&A format (do this first)

As described in section 4. Run wiki content through GPT-4o-mini at scrape time to generate Q&A pairs. Embed the questions for retrieval, inject the answers as context. This addresses the root cause of vague answers.

### Priority 2: Add answer-type metadata to chunks

Tag each chunk as factual/list/location/explanation and inject the tag into context so the system prompt can apply different length rules per answer type.

### Priority 3: Reduce top-K from 5 to 2-3

Less retrieved context = less for the model to feel obligated to cover.

### Priority 4: Consider a two-step RAG response

Instead of passing raw chunks to the realtime model, add an intermediate step:

```
1. search_game_knowledge returns top-3 chunks
2. A fast GPT-4o-mini call extracts the single best answer sentence from the chunks
3. That extracted sentence is injected as a "confirmed fact" into the realtime model's context
```

This removes the paraphrasing problem entirely. The realtime model gets a pre-extracted answer, not a wiki chunk to summarise. Adds ~100ms latency but significantly improves answer quality and brevity.

### Priority 5: Cache the most common questions

The game wiki has a finite set of frequently-asked questions (spawn locations, weapon stats, ability descriptions). Pre-answer these during scrape time and store as exact-match lookups. If the user's question matches, inject the pre-written one-sentence answer directly — no RAG required.

---

## 7. Summary: What to Change Now vs. Later

### Immediate (prompt-only changes, no code):

1. **Add `## Length` section** to system prompt with per-question-type sentence limits
2. **Add `## Tone: never fawning`** to explicitly ban sycophantic openers
3. **CAPS the key prohibitions** (NEVER start with preamble, NEVER offer to elaborate)
4. **Reframe the role** from "voice assistant" to "lookup tool"
5. **Add the tool preamble instruction** ("Checking that." before tool calls)
6. **Keep and improve the good/bad examples** — this is the strongest element, don't cut it

### Short-term (requires code/pipeline changes):

7. **Pre-process RAG chunks to Q&A format** — highest ROI architectural change
8. **Reduce top-K to 2-3** — simple config change
9. **Set `max_response_output_tokens: 200`** — safety cap, not primary brevity control

### Medium-term:

10. **Two-step RAG response** — extract fact before passing to realtime model
11. **Add answer-type tags** to chunk metadata
12. **Pre-answer cache** for common game questions

---

## 8. Key Sources

- OpenAI Realtime Prompting Guide (Feb 2026): https://cookbook.openai.com/examples/realtime_prompting_guide
- OpenAI Realtime Models Prompting Docs: https://platform.openai.com/docs/guides/realtime-models-prompting
- Voice Principles (Clearleft) — compiled platform guidelines from Alexa, Google, Apple, Microsoft: https://voiceprinciples.com/
- Google VUI Design Principles: https://developers.google.com/actions/design/principles
- IBM Conversational Design Guidelines (progressive disclosure): https://conversational-ux.mybluemix.net/design/conversational-ux/
- SYSTEM-PROMPT-V2.md reviewed from: `docs/SYSTEM-PROMPT-V2.md`
- Related prior research: `shared/research/voice-conversation-patterns/BRIEF.md` (barge-in, VAD, session architecture)
