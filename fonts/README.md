# fonts/

Drop test fonts here; `test/test-fonts.mjs` picks up every `.ttf`, `.otf`, `.woff` and
`.woff2` automatically (or set `FONTS_DIR`). Files in this folder are gitignored
(except this README).

For container parity checks, name wrapped fonts after the file they were made from:

```
Foo.ttf   Foo.ttf.woff   Foo.ttf.woff2      ← compared against Foo.ttf
Bar.otf   Bar.otf.woff   Bar.otf.woff2      ← compared against Bar.otf
```

(`Foo.woff` / `Foo.woff2` also work — the test reads the container's flavor header and
matches `OTTO` to `Foo.otf` and TrueType to `Foo.ttf`.) Include at least one variable TTF
and one CFF-flavoured OTF to cover `gvar`/`HVAR` and the charstring interpreter.

WOFF/WOFF2 versions of any font can be generated with fontTools:

```python
from fontTools.ttLib import TTFont
f = TTFont("Foo.ttf"); f.flavor = "woff2"; f.save("Foo.ttf.woff2")   # pip install fonttools brotli
```
