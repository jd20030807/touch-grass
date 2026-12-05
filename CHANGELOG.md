# Changelog

## 0.2.2 - 2026-12-05

- Close the reminder on Yes or No. Yes saves your coin before closing.

## 0.2.1 - 2026-12-05

- Award coins only for Yes on scheduled reminders. Test reminders and chat requests do not change your wallet.

## 0.2.0 - 2026-12-04

- Answer Yes or No on each break reminder and earn one coin for each Yes.
- Open the Treat Shop from the menu bar or the reminder. Buy a fish biscuit, water saucer, or yarn ball and use it with any of your companions.
- Keep your coin balance and unused items on your Mac between sessions.

## 0.1.10 - 2026-09-28

- Count Codex and Claude Desktop activity directly in the local companion, without requiring trusted lifecycle hooks
- Run reminder schedules from the always-on companion so active-time, snack, meal, wind-down, and bedtime reminders work independently of chat events
- Resume counting automatically whenever either desktop app is reopened, frontmost, and the Mac has recent input
- Keep hooks as an optional signal for terminal and editor sessions
- Make health checks fail clearly when automatic timing is disconnected, instead of treating a working popup window as a healthy timer

## 0.1.9 - 2026-08-27

- Bring a hidden bundled cat back by choosing her again, instead of leaving no way back short of resetting everything
- Call companions by name in every message, rather than by their lowercase id
- Show only the cats still in rotation on reminders that have no animation of their own
- Treat a companion too old to report its build as out of date in health checks, instead of quietly passing
- Count coding time in JetBrains IDEs, Android Studio, Kitty, Hyper, and Tabby
- Add `npm run uninstall:macos-helper` and an Uninstall section, since the companion now restarts itself and cannot simply be quit
- Note that updates apply to new conversations

## 0.1.8 - 2026-08-27

- Write the data folder as `~/.touch-grass` in health checks, so sharing one does not reveal your account name; a folder outside your home is still shown in full so it can be fixed

## 0.1.7 - 2026-08-27

- Say so when a newly added companion's animations live outside your home folder, where the banner cannot read them, without printing the path to your home folder
- Describe the banner's file access accurately in the security policy

## 0.1.6 - 2026-08-27

- Count coding time when Codex runs in a terminal, not only in the Codex desktop app
- Rename the second bundled cat from “You” to Yuzu, so the product stops talking about “you” when it means the cat; existing preferences migrate automatically
- Refuse an unknown companion name instead of confirming it and quietly showing a bundled cat
- Let a bundled cat be hidden with `companions remove`, and refuse to hide the last one
- Say when a reminder cannot be previewed because it is turned off
- Report the companion's build in `doctor` and flag when it is older than the plugin
- Match coding apps by exact identifier, so unrelated apps are no longer mistaken for editors
- Only open Touch Grass's own banner page, and stop granting the banner read access to the whole disk
- Document prerequisites and how to update

## 0.1.5 - 2026-08-27

- Keep the popup companion running across restarts by registering it as a login agent, so reminders no longer stop for good after the first reboot
- Replace a running companion when you upgrade, instead of leaving the previous build in place
- Hold a reminder until the companion is available again, rather than marking it delivered when no banner could be shown

## 0.1.4 - 2026-08-27

- Let a custom reminder skip its own animation and arrive with both bundled companions, the way the welcome banner looks
- Keep requiring a real file when an animation path is given
- Space reminders at least five minutes apart, so clocks that come due together arrive as separate nudges instead of several banners at once
- Keep a wind-down you already customized when you only move your bedtime

## 0.1.3 - 2026-08-27

- Add lunch and dinner as built-in reminders, at noon and 6 PM by default
- Reuse each companion's snack animation for both new reminders, so existing cat packs stay complete
- Accept `lunch` and `dinner` files in a custom cat pack when you want them to have their own art

## 0.1.2 - 2026-08-27

- Reclaim the shared schedule lock as soon as a killed hook could have left it behind, so a rare mid-write kill no longer blocks Codex and Claude Code reminders for ten seconds
- Label session leases with the app that actually fired the hook, so launching Codex from inside a Claude Code shell (or the reverse) credits presence to the right app
- Expire unknown-host presence leases after five minutes instead of thirty-five
- Explain in the README that installing on both Codex and Claude Code shares one schedule with no duplicate popups

## 0.1.1 - 2026-08-27

- Add a one-time install-success banner featuring both bundled companions in their original static artwork
- Clarify that automatic timing begins in a new task after the plugin hooks are reviewed

## 0.1.0 - 2026-08-26

- Initial local-first activity engine
- Codex and Claude Code marketplace/plugin packaging
- Water, stretch, snack, walk, eye-rest, and two-stage bedtime presets
- Independent active-time and clock-time schedules for each reminder group
- Local popup reminder banner with mandatory matching cat-GIF slots
- Natural-language customization and acknowledgements with no settings panel
- Chat-first configuration skill and custom companion import
- Public-release check requiring two complete bundled cat packs
- One-time first-use explanation and a guard against chat-only reminder simulation
- Native macOS popup companion with a private local reminder bridge
- Complete transparent six-action GIF packs for the real cats Nian and You
- Smoother eight-frame loops, with natural circle turns replacing the original walk cycles
- Stable two-axis registration, full-frame keyframe interpolation, and edge clearance for corrected eye-rest, stretch, and snack loops
- Explicit wind-down preview routing with temporary companion selection
- Independent random companion selection for every reminder instead of alternation
