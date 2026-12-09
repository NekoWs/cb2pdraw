# Probes: conditional family, both forms (spec v1.3 §7.3)
# Form A: static predicate without t/speedExpression -> compose `draw grid ... where` native culling
/particleex conditional flame 0 5 0 1 1 1 1 0 0 0 3 3 3 "x*x+y*y+z*z<9" 0.5 40
# Form B: speedExpression present -> flat single-line filter `burst instanced` with cb_v* speed chain
/particleex conditional blaze 0 0 0 1 1 1 1 0 0 0 4 4 4 "x*x+y*y<16" 0.5 60 "vy = sin(t) * 0.2" 0.05