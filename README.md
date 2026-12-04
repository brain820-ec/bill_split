# Split the Bill 🦆

*No fowl play.*

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshot-dark.png">
  <img src="docs/screenshot-light.png" alt="Split the Bill: four ducklings in the flock, items assigned to them, and the summary showing each person's share with 'All your ducks in a row!'">
</picture>

A small web app for splitting a bill item by item. It's built for restaurant receipts but works for anything, and every person at the table is a duckling. It has no dependencies.

**Live:** https://brain820-ec.github.io/bill_split/

## Use it

Open `index.html` in a browser. There's no build step and nothing to install.

1. **Add the flock.** Each person becomes a duckling in their own colour. Tap a duckling to change its hat.
2. **Get the items in:**
   - Click **Copy AI prompt**, paste it into your AI chat with a photo of the receipt, and copy the CSV it returns.
   - Click **Import CSV** and paste it in, or drop or choose a `.csv` file. AI chatter and ``` fences around the CSV are ignored. Any lines that can't be read are shown after import, so you'll see the AI's notes about a mismatch with the receipt total.
   - Or click **Add item** to enter items by hand.
3. **Tap ducklings onto each item.** If several are tapped, the item is split evenly between them, and **Whole flock** assigns everyone. The webbed-foot button splits a multi-quantity row (for example `3 × Peroni`) into single units.
4. **Bill-wide rows** (service charge, discounts: the ripple icon) and the optional tip are spread across people **in proportion to what they spent**. Rows with names like service, discount, tip or voucher, and any negative amounts, are marked bill-wide automatically. You can toggle this per row.
5. **Unassigned items** have a lost duckling perched on them. Click "still needs a home" or the "needs a home" badge to jump to each one in turn.
6. When everything adds up, your ducks are in a row and they'll show you.
7. **Copy summary** gives a plain-text breakdown to paste into the group chat. It's always in real pounds.

CSV format:

```
Quantity,item_name,cost
2,Margherita pizza,23.00
1,Discount,-2.85
1,Service charge,3.21
```

`cost` is the **line total**, not the unit price.

### Little duck touches

- **Ducklings for everyone.** Each person is a duckling in their own colour. Tap one in the flock list to cycle its hat: bow tie, beanie, sunglasses, flower, party hat, crown or top hat.
- **Bob and ripple.** Tapping a duckling onto an item makes its chip bob, as if it just landed on the water, with a ripple ring spreading out.
- **Lost ducklings.** An unassigned item has a little grey duckling perched on its corner, looking around for a home. Jumping to it sends ripples out from the item.
- **All your ducks in a row.** When every item is assigned and the totals balance, the whole flock waddles across the bottom of the screen in a line, led by the first person in the summary.
- **Dipping total.** When the total changes, it ducks under the water and pops back up with the new number.
- **A quiet pond.** With no items yet, a lone duck paddles back and forth on the empty pond.
- **Tumbling rows.** Imported items tumble into the list one by one.
- **Day and night.** The theme button is a duck that's awake by day and tucks its head in to sleep at night (with z's). Night mode is a moonlit pond with fireflies, and waves drift along the bottom of the page in both themes.
- **Quacks (optional).** Synthesised in the browser, with no audio files. Ducks quack when assigned, a rubber duck squeaks when something's deleted, and the flock quacks in chorus at the finale. Off by default: turn them on with the speaker button.
- **Duck puns throughout**, but anything to do with actual money stays plain.

<details>
<summary><strong>Easter eggs</strong> (spoilers!)</summary>

- **Duck bucks.** The **Ɖ Duck bucks** button next to the total converts every amount at the official breadcrumb rate of Ɖ2 = £1. The copied summary still uses real pounds.
- **Bread!** Put any bread on the bill (garlic bread, naan, focaccia, toast…). A 🍞 appears on the item, a toast announces that the ducks have spotted it, and every duckling stares at it and hops hopefully.
- **Sailor hats.** Add someone called Donald or Daffy and they turn up already wearing a sailor hat. Try changing it.
- **Flighty logo.** Tap the logo duck five times quickly. It quacks, flies off the screen and comes back.

</details>

The bill autosaves to your browser (`localStorage`). **New bill** clears the items and tip but keeps the flock.

## Host it

Any static host works. This repo is served by GitHub Pages from the root of `main`.

Copying to the clipboard needs a secure context (HTTPS or `localhost`). When the app is opened as a `file://` page, it falls back to a legacy copy method.

## Files

- `index.html`: markup
- `styles.css`: pond theme (light and night), layout, animations
- `app.js`:
  - `Core` holds the pure parsing and split maths, which you can `require()` in Node for tests.
  - Below it is the UI: duck drawings (inline SVG), sound (Web Audio) and interactions.

All money is handled in integer pence. Shares are rounded with the largest-remainder method, so everyone's totals always add up exactly to the bill.
