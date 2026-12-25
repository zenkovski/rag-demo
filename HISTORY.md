[Česky](docs/cs/HISTORY.md)

# Version history

What changed in each version, why, and whether it helped. Numbers question by question: [RESULTS.md](RESULTS.md).

Abbreviations: ZP = Labour Code, ZZ = Employment Act, ZNP = Sickness Insurance Act, NV 590 = Government Decree 590/2006. DPČ / DPP = the two kinds of work-outside-employment agreements under Czech law (agreement to perform a job / agreement to complete a job).

| Version | Main change | Correct (66 questions) | Correct § among 5 chunks (56) |
|---|---|---|---|
| v1 | e5-base locally, free model `nemotron-3-super` | 54 | 47 |
| v2 | question rewrite, BM25 + RRF, e5-large via API, `deepseek-v4.1-flash` | 60 | 53 |
| v3 | LLM picks 5 of 20 candidates, mzda × plat (wage × salary) note, follow-up lookup | 65 | 56 |
| v3.1 | the answer is written by `deepseek-v4-pro`, useful "I don't know" | 66 | 56 |

## v1 → v2: retrieval

| Problem in v1 | Change in v2 |
|---|---|
| People write „výplata“ ("pay") and „odejít“ ("to leave"), the law says „mzda“ ("wage") and „okamžitě zrušit“ ("terminate with immediate effect"). | **Question rewrite** into the language of the law (LLM). |
| Search by meaning sometimes misses the exact word. | **BM25** (word-based search) over the rewritten question, combined with **RRF**. |
| For DPČ the model added "300 hours a year" (that applies only to DPP). | **Stricter rules** in the prompt. |
| e5-base runs only locally (1 GB), not on the website. | **e5-large via API**, the same model in the measurements and on the website. |

Retrieval step by step (correct § among 5 chunks, 56 questions):

| Step | hit@5 |
|---|---|
| e5-base | 47 |
| e5-large | 50 |
| + BM25 over the lay question | **44** (worse: the word „výplata“ is not in the law) |
| + question rewrite, BM25 over the rewrite | 53 |
| + selection via LLM, paragraph 1 and references | 56 |

## v2 → v3: errors by step

Every error arises either in **retrieval** (the model did not get the correct paragraph) or in **reading** (it got it but used it wrongly).

| Error in v2 | Step | Fix |
|---|---|---|
| Sickness benefit: how much money | retrieval (§ 29 ZNP only 11th) | LLM picks 5 of 20 + lookup of "according to paragraph 2" |
| Paternity benefit: length and amount | retrieval (§ 38c only 10th) | LLM picks 5 of 20 |
| Night work 20 % instead of 10 % | reading (mzda × plat) | the chunk carries the note "applies to mzda / plat" |
| Assessment (posudek) "must not" instead of "need not" | reading | rule „není povinen“ ("is not obliged to") = need not; stable only with the Pro model (v3.1) |

Two fixed rules without AI:
- For a selected paragraph 2, 3… paragraph 1 of the same § is added. This fixed the regression on rest between shifts.
- Paragraphs that a chunk refers to ("in the amount according to paragraph 2") are looked up.

## v3 → v3.1: unstable reading and needless "I don't know"

- The cheap model read the same paragraph correctly once and wrongly another time. Changing the fifth chunk in the context was enough.
- It often said "I don't know" even though it had the answer in front of it („Mám nárok na lékaře?“ / "Am I entitled to a doctor?").
- Experiment on 5 problem questions: the new prompt alone fixed 3, a stronger model alone 3, both together 5.
- That is why `deepseek-v4-pro` writes the answer. The rewrite and selection are still done by the cheap Flash.
- Drawback: Pro cites less often, not after every sentence.

## Hidden reasoning of the model

Before answering, DeepSeek Flash silently "thought", up to 4 800 tokens in the chunk selection. The step took 30 s and cost 10× more. Since v3 it is turned off (`reasoning: {enabled: false}`): the step takes 1.5 s and quality did not get worse. Most of the total $0.66 was spent on this before I found it.

## A larger source

The first version had 5 topics of the Labour Code (260 paragraphs). Now 4 regulations (2 475 paragraphs). On the same 24 questions retrieval did not get worse (24 of 24). Measurement of the first version: `data/archive_5temat/`.

## Red-Team fixes (21 Oct 2026)

Three Medium findings from an external red-team run, fixed and deployed the same day: a non-ASCII `X-API-Key` no longer causes HTTP 500 (RT-RAG-01); the site now sends a Content-Security-Policy and other security headers via `site/vercel.json` (RT-RAG-03); an answer without a valid `[n]` citation is replaced by "Nevím" in both `service.py` and `ask.js` (RT-RAG-07). Details: [threat model](security/threat-model.md) T1 and T8.

## Pentest fixes (23 Oct 2026)

A second scan (Strix) got past two of the defences:

- The output gate let through any answer that *started* with "Nevím". Text could be hidden after it. Now only the exact sentence passes.
- The question counters lived in the memory of one function. A new instance started from zero. They moved to a shared database.

## New model provider (21 Dec 2026)

Live answers now come from Ollama Cloud, with the same DeepSeek models. The service has no embeddings, so live questions are searched by words only. I measured the cost before the switch: the right paragraph is among the 5 passages in 105 of 112 questions, before it was 111. The page says when this mode is on. The counters are now a small Cloudflare Worker with a D1 database, and a question is refused when they do not answer.

## New look (22 Dec 2026)

Plain paper themes instead of glowing colours, and less work for slow phones.

## Security review (24 and 25 Dec 2026)

In the code. The website parts have been live since 25 December:

- The body limit of the REST API counts the bytes that really arrive, so a request sent in chunks cannot get around it.
- A live question that already cost money stays in the daily quota, also when a later step fails.
- The REST API has a daily limit of live questions per key.
- The website counts an IPv6 connection as one visitor. Before, one connection could use 2^64 addresses and get a new limit with each.
- The origin filter knows only our own addresses. It accepted other names on vercel.app too. It is a filter against simple bots, not a protection.
