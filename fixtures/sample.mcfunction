# cb2pdraw fixture — every family, both alias spellings, and the diagnostic classes.
# Generated output must pass ParticleViewer headless validation (spec §10.3).
# Note: /execute passthrough is deliberately absent — validate-only has no game world.

# --- comment units (passed through, no diagnostics) ---

# --- normal family (ACB concatenated spelling) ---
/particleex normal flame 0 5 0 1 1 1 1 0.1 0.1 0.1 0.2 0.2 0.2 30 40
/particlex normal crit 1 2 3 1 0.5 0.5 1 0.2 0.2 0.2 0.1 0.1 0.1 20 0
/particleex normal blaze 0 -2 7 1 0.8 0.2 0.5 0.5 0.05 0.1 0.1 0.1 0.1 1 -1
/particleex normal villager_happy 0 0 0 1 1 1 1 0.1 0.1 0.1 0.2 0.2 0.2 0 10
/particleex normal guardian 0 0 0 1 1 1 1 0.2 0.2 0.2 0.3 0.3 0.3 99999999 10
/particleex normal myrealm:fire_work 0 0 0 1 1 1 1 0.1 0.1 0.1 0.2 0.2 0.2 10 20
/particleex normal ???blurp 0 0 0 1 1 1 1 0.1 0.1 0.1 0.2 0.2 0.2 10 20

# --- parameter families (both spellings; hyphenated ExParticle style) ---
/particleex parameter flame 0 5 0 1 1 1 1 0 0 0 0 6.283185307179586 "x=2*cos(t);z=2*sin(t)" 0.5
/particlex rgba-parameter flame 0 5 0 1 1 1 1 0 0 0 0 6.283185307179586 "cr=sin(t);alpha=0.8" 0.5
/particlex polar-parameter flame 0 5 0 1 1 1 1 0 0 0 0 6.283185307179586 "dis=2+0.5*sin(3*t);s1=t" 0.5
/particlex rgba-polar-parameter flame 0 5 0 1 1 1 1 0 0 0 0 6.283185307179586 "dis=2;cr=0.5;alpha=0.9" 0.5
/particlex rgba-tick-parameter flame 0 5 0 1 1 1 1 0 0 0 0 6.283185307179586 "cr=sin(t);alpha=0.5" 0.5 5
/particlex rgba-tick-polar-parameter flame 0 5 0 1 1 1 1 0 0 0 0 6.283185307179586 "dis=2;cr=sin(t);alpha=0.7" 0.5 5
/particlex tick-polar-parameter flame 0 5 0 1 1 1 1 0 0 0 0 6.283185307179586 "dis=3;cr=t" 0.5 5
/particleex parameter flame 0 5 0 1 1 1 1 0 0 0 0 6.283185307179586 "cr=0.5" 0.5

# --- tick variants with speedExpression (dynamic velocity chain) ---
/particleex tickparameter flame 0 5 0 1 1 1 1 0 0 0 0 6.283185307179586 "x=cos(t);z=sin(t)" 0.5 5 "vy=-9.8*t+1"
/particlex tickparameter void 0 5 0 1 1 1 1 0 0 0 0 6.283185307179586 "vx,vy=(1,2,3);alpha=0.5" 0.5 5 "destroy=1;t=2"
/particlex tickpolarparameter void 0 5 0 1 1 1 1 0 0 0 0 6.283185307179586 "dis=2+random();s1=t" 0.5 5 "vy=random()*2-1"

# --- random() in a static program — W-RANDOM fires exactly once per file ---
/particlex polar-parameter flame 0 5 0 1 1 1 1 0 0 0 0 6.283185307179586 "dis=2+random();s1=t" 0.5

# --- parameter edge cases ---
/particlex tickparameter stone 0 0 0 1 1 1 1 0 0 0 0 6.28 "x=cos(t);z=sin(t)" 0.5 5 10 "vy=1" "ring1"
/particleex parameter ice 0 0 0 1 1 1 1 6.28 0 "x=cos(t)" 0.1
/particlex tickparameter slime 0 0 0 1 1 1 1 0 0 0 0 6.28 "x=cos(t)" 0.5 0
/particleex parameter stone 0 0 0 1 1 1 1 0 0 0 0 6.28 "x=cos(t)" 0
/particleex parameter flame 0 5 0 1 1 1 1 0 6.28 "x=;z=" 0.5
/particleex normal endrod 0 0 0 1 1 1 1 0.1 0.1 0.1 0.2 0.2 0.2 10 20 "vy=1" 0.5 group1 extra

# --- conditional ---
/particleex conditional flame 0 5 0 1 1 1 1 0.5 0.5 0.5 1 1 1 "x*x+y*y<1" 0.25
/particlex conditional blaze 0 0 0 1 1 1 1 1 1 1 10 10 10 "dis<8" 1
/particleex conditional vortex 0 5 0 1 1 1 1 0.5 0.5 0.5 ~ ~ ~ "x*x+y*y<1" 0.25
/particleex conditional bat 0 0 0 1 1 1 1 1 1 1 112 112 112 "dis<100" 1

# --- unsupported family / unknown root (comment fallback) ---
/particleex text "Hello world" 0 5 0 1 1 1 1
/particlefoo normal flame 0 0 0 1 1 1 1

# --- passthrough (validate-only safe) ---
/pdraw camera look 12 10 16 0 7 0 40 0

# --- trailing-backslash continuation marker ---
/particleex normal stone 0 0 0 1 1 1 1 0.1 0.1 0.1 0.2 0.2 0.2 5 10 "vy=1" 0.5 \