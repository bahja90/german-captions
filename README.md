# Zweizeile: German captions with English or Arabic

Zweizeile ("two lines") shows the German line and its translation together on any video site. Click any German word to see what it means.

## Install (2 minutes)

1. Unzip `german-captions.zip` somewhere you'll keep it (for example `Documents/german-captions`).
2. In Chrome, open `chrome://extensions`.
3. Turn on **Developer mode** (top right).
4. Click **Load unpacked** and pick the unzipped `german-captions` folder (the one that contains `manifest.json`).
5. The settings page opens. Press **Set up free translation** once: Chrome downloads its built-in German translator (about half a minute). No account or key is needed. Keys for extra features are under **Optional extras**.
6. Pin the extension (puzzle icon → pin) so the menu is one click away.

## Use it

- Open a YouTube video that has German captions (for example any "Easy German" video) and press play. German appears in white, English in yellow, and YouTube's own captions are hidden.
- **Click a German word**: the video pauses and a card shows the meaning in this sentence, plus dictionary entries from Wiktionary (base form too, so "ging" also shows "gehen"). Press **☆ Save** to keep it.
- **Toolbar menu**: turn German or English on or off, change text size, and see the status for the current video.
- **Videos without German captions**: press **🎤 Live listen** in the menu. The video's audio is transcribed live by Deepgram (needs a Deepgram key in Settings).
- **Saved words**: Settings → Saved words, with CSV export (works with Anki).

## Study tools

Buttons at the top left of the video, plus keyboard shortcuts: **A** previous line, **D** next line, **S** repeat this line, **Z** slow speed (0.75×), **X** pause after each line, **V** transcript panel, **T** German/translation/both, **B** save line, **G**/**H** timing (every line, click a time to jump, click a word for its card). In a word card, 🔊 reads the word aloud with your computer's German voice, and the grammar line shows the article, genitive and plural (nouns) or the main verb forms.

## Smoother captions (v0.7)
- **Status light** (top left of the video): green = on, grey = paused, yellow = loading or translating, red = Live listen, orange = the audio doesn't sound German. It shows words for a few seconds after a change, then shrinks to a dot; hover it to read it.
- **T** switches between German + translation, German only and translation only (also the DE+EN button in the toolbar).
- **G / H** move the captions a quarter second earlier / later if they're out of sync.
- **B** saves the line on screen. Saved lines are on the review page (Saved lines tab), with a link back to that moment in the video.
- **Hover** a German word for a quick meaning; click it for the full card.
- **Size, height and background** are in the toolbar menu. You can also drag the caption card up or down; double-click it to put it back.
- **Per show**: German / translation choice, translation language and timing nudge are remembered for each Netflix show or YouTube channel.
- **Audio language changes** are noticed: switching Netflix (or a multi-audio YouTube video) to another audio language shows a note, and Live listen warns when a part doesn't sound German.
- **Steady live captions**: in Live listen, a line waits (up to a second) for its translation so both appear together, and the card no longer jumps in width.

## Free translation, no keys (v0.9)
Translations come from the translator built into Chrome (Chrome 138 or newer). It runs on your computer, so it's free, has no daily limit, can't be blocked like the free Google Translate service, and works offline. Chrome only downloads a language after a click in one of the extension's own pages, so the first time you watch, a small note on the video offers **Set up free translation** (it's also in the toolbar menu and Settings). Each target language (English, Arabic) downloads once. Order of preference: DeepL (if you add a key), Netflix's own subtitles in your language, Chrome's translator, then free Google Translate and your Google AI key as backups. The toolbar menu says which one is in use.

## English or Arabic
The translation can be **English or Arabic**. Switch it with **Translate into** in the toolbar menu (or Settings → Translation). Arabic changes the line under each German caption (shown right to left), the meaning in word cards (dictionary meanings are translated into Arabic; hover one to see the English original), the ✨ explainer (notes in Arabic), and Live listen. On Netflix the extension uses Netflix's own Arabic subtitles when the title has them, otherwise DeepL (if a key is set), free Google Translate, or your free Google AI key. On YouTube it uses YouTube's Arabic machine translation first, then upgrades it the same way.

## Netflix
Open any title that has German subtitles (for example the German series *Dark*). Start playing; the extension asks Netflix for its German subtitle file and shows German + English with the same tools as on YouTube. If you reloaded the extension while Netflix was open, reload the Netflix tab once. You don't need to switch Netflix's own subtitles on; the extension hides them while it runs.

**Dubbed shows (for example the anime *Ultraman*):** when you listen to a German dub of a show made in another language, Netflix's German subtitles are translated from the original script, not from the German dub, so they often say something different from the voices. If Netflix has German closed captions for the dub, the extension uses those (they match the audio). If not, it shows a note on the video: press **Alt+Shift+L** (⌥⇧L on Mac) or **🎤 Live listen** to caption what the German voices say (about half a second behind). Lines heard this way are saved, so rewinding or rewatching shows them exactly in sync. A label in the study toolbar says whether the captions match the audio. The shortcut can be changed at chrome://extensions/shortcuts.

## Word colours
New words that are among the 2000 most common in German film and TV get a blue underline: learn those first. Words you're learning get a yellow highlight. Open a word card and choose New, Learning or Known, or Shift-click a word to mark it known. Saving a word with ☆ marks it as learning. In Settings you can say you already know the most common 100 to 2000 words. Frequency list: FrequencyWords by Hermit Dave (OpenSubtitles 2018), CC BY-SA 4.0.

## Explain a line (free with the Google AI key)
Press **E** or the ✨ button to explain the current line, or click a word and pick **Explain this sentence**. You get a natural translation, idioms and slang with usage notes, the grammar at work, and the tricky words. Answers are cached, so a line costs one call only once.

## Review saved words
Save words with the ☆ in the word card. Open the extension menu and press **Review saved words** (the badge shows how many are due). Each card shows the word in the sentence you saw it in; press Space to reveal, then 1 Again, 2 Good, 3 Easy. Spacing works like Anki (1 day, 3 days, then growing). Up to 20 new words a day. The card links back to the moment in the video.

## Who is speaking (auto-captions)

YouTube's auto-generated German captions have no punctuation and no speaker information. With a free **Google AI key** (Settings; or an optional paid Anthropic key), the extension sends the caption text to Gemini (or Claude) in chunks (the part you're watching first). The model adds punctuation and splits it into speaker turns, and the extension puts them back on the video's timeline: each speaker gets their own line with a colored dash, and a quick back-and-forth keeps the previous line on screen. Results are cached per video. Without a key you see YouTube's lines as before.

## How it works

| Part | File |
| --- | --- |
| Finds the German caption track and fetches German + YouTube English | `src/inject.js` |
| Turns caption data into timed lines (also merges word-by-word auto-captions) | `src/captions.js` |
| Overlay, sync with video, word card | `src/content.js`, `src/overlay.css` |
| DeepL, Wiktionary, saved words, live listen control | `src/background.js` |
| Tab audio capture + Deepgram streaming | `src/offscreen.js` |
| Toolbar menu and settings | `src/popup.*`, `src/options.*` |

DeepL translations are cached per video, so rewatching uses no quota.

## Known limits in v0.4

- YouTube only. Other sites come in step 3.
- YouTube auto-generated German captions often have no punctuation, so lines are split on pauses and the English is a bit rougher than with hand-made captions.
- Live listen shows text about 1 second after it's spoken.
