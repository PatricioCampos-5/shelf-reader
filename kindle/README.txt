KOReader kit for a jailbroken Kindle Paperwhite
===============================================

What's inside (copy the "koreader" folder onto your Kindle and merge it):

  koreader/plugins/bookdrop.koplugin   Book Drop: send books from your phone over Wi-Fi
  koreader/fonts/                      Literata, Source Serif 4, EB Garamond, Atkinson Hyperlegible
                                       (regular, bold, italic, bold italic; SIL Open Font License)
  koreader/styletweaks/Presets/        One-tap layout presets for the Style tweaks menu

Install (one time, needs a computer and a USB cable)
  1. Plug the Kindle into the computer. It shows up as a drive called "Kindle".
  2. Copy this "koreader" folder onto the Kindle drive, next to the existing
     "koreader" folder, and choose Merge / Replace when asked. Nothing of yours is deleted.
  3. Eject the Kindle, then restart KOReader (top menu > Exit > Restart KOReader).

Using Book Drop
  - In KOReader open the top menu, Tools (wrench), Book Drop, Start Book Drop.
  - Turn on Wi-Fi if asked. Tap "Show QR code" and scan it with your iPhone camera,
    or type the address shown into Safari. Phone and Kindle must be on the same Wi-Fi.
  - Tap "Choose books" on your phone. Books appear in KOReader's file browser.
  - .ttf/.otf files go to koreader/fonts (restart KOReader to use them).
  - .css files go to koreader/styletweaks (they appear under Style tweaks > User style tweaks).
  - Book Drop stops when the Kindle sleeps. To start it with a gesture, add
    "Book Drop: start or stop Wi-Fi upload" under Settings > Taps and gestures.

Note: Book Drop has no password. Anyone on the same Wi-Fi can send files while it's on,
so turn it off when you're done (it also turns off when the Kindle sleeps).
