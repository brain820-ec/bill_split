# Bill Split

A small, dependency-free web app for splitting a bill item by item. It's built for restaurant receipts but works for anything.

## Use it

Open `index.html` in a browser. There's no build step and nothing to install.

1. **Add people.**
2. **Get the items in:**
   - Click **Copy AI prompt**, paste it into your AI chat with a photo of the receipt, and copy the CSV it returns.
   - Click **Import CSV** and paste it in, or drop or choose a `.csv` file. AI chatter and ``` fences around the CSV are ignored. Any lines that can't be read are shown in a toast, so you'll see the AI's notes about a mismatch with the receipt total.
   - Or click **Add item** to enter items by hand.
3. **Tap people's chips on each item.** If several people are tapped, the item is split evenly between them. The ✂️ button splits a multi-quantity row (for example `3 × Peroni`) into single units.
4. **Bill-wide rows** (service charge, discounts, rows with a 🌐 icon) and the optional tip are spread across people **in proportion to what they spent**. Rows with names like service, discount, tip or voucher, and any negative amounts, are marked bill-wide automatically. You can toggle this per row.
5. **Copy summary** gives a plain-text breakdown to paste into the group chat.

CSV format:

```
Quantity,item_name,cost
2,Margherita pizza,23.00
1,Discount,-2.85
1,Service charge,3.21
```

`cost` is the **line total**, not the unit price.

The bill autosaves to your browser (`localStorage`). **New bill** clears the items and tip but keeps the people.

## Host it

Any static host works. For GitHub Pages, push the repo and enable Pages for the root of the default branch.

Note that copying to the clipboard needs a secure context (HTTPS or `localhost`). When the app is opened as a `file://` page, it falls back to a legacy copy method.

## Files

- `index.html`: markup
- `styles.css`: light and dark themes, layout, animations
- `app.js`: `Core` holds the pure parsing and split maths, which you can `require()` in Node for tests. Below it is the UI.

All money is handled in integer pence. Shares are rounded with the largest-remainder method, so everyone's totals always add up exactly to the bill.
