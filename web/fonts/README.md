# The sentence's type

The inbox opens on one sentence ("7 件事需要你。" / "All clear."), and that
sentence is set in a serif of its own: Instrument Serif for its letters and
digits, Noto Serif SC for its Chinese. Both are under the SIL Open Font
License (the two OFL files here), and both are subset to what the sentence
can say, so together they weigh 20 KB and are inlined into the stylesheet at
build time (`scripts/build-web.mjs`, the `.woff2` loader): no request of
their own, nothing to serve, and the same face on every device.

- `hero-latin.woff2`: Instrument Serif Regular, ASCII 32–126.
- `hero-cjk.woff2`: Noto Serif SC Regular, 件事需要你全部处理完了。，

A character the subsets lack falls back to the page's own font, so when a
word of the sentence changes, make the subset again. With
[subset-font](https://www.npmjs.com/package/subset-font) in a scratch
directory (nothing here depends on it):

    node -e "const s=require('subset-font'),f=require('fs');\
    s(f.readFileSync('InstrumentSerif-Regular.ttf'),\
    Array.from({length:95},(_,i)=>String.fromCharCode(32+i)).join(''),\
    {targetFormat:'woff2'}).then(b=>f.writeFileSync('hero-latin.woff2',b))"
    node -e "const s=require('subset-font'),f=require('fs');\
    s(f.readFileSync('NotoSerifSC-Regular.otf'),'件事需要你全部处理完了。，\
    ',{targetFormat:'woff2'}).then(b=>f.writeFileSync('hero-cjk.woff2',b))"

The sources: [Instrument Serif](https://github.com/Instrument/instrument-serif)
(`fonts/ttf/InstrumentSerif-Regular.ttf`) and
[Noto Serif CJK](https://github.com/notofonts/noto-cjk/tree/main/Serif)
(`SubsetOTF/SC/NotoSerifSC-Regular.otf`).
