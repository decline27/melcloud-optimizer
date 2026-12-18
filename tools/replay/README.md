# Replay bench (offline)

Runs the app's own price-window and coast decision code over the hourly archive the app keeps
(`heating_archive`), checks it against what each hourly run recorded, and holds a house-model
harness that reports nothing until there is enough data. It runs on this Mac only: nothing here
is part of the Homey app, nothing is scheduled, and nothing is written to the Homey.

    npm run replay:fetch    # read a snapshot (named, non-secret keys only) into replay-data/
    npm run replay          # report on the newest snapshot
    npm run replay -- --tomorrow-hour 13
    npm run replay -- --from 2026-12-03T00:00
    npm run replay -- --set price_shift_coast_min_gain=0.3

Scoring starts at the last settings/build change (the snapshot holds only the current settings).
The what-if (`--set`) counts decisions with the room as recorded; it gives no money figures.
Money what-ifs wait until the house model beats its naive baseline on held-out days.

Section 4, "Where the money is", is arithmetic on the recorded hours: what space heat and hot
water paid against each day's mean price, the hot-water reheats that were free to move against
the day's two cheapest hours, the coasts the gain test refused, boost hours, hours outside the
comfort band, and how often the targets changed. Its best cases know every price in advance and
ignore comfort, so they are ceilings, not forecasts.
