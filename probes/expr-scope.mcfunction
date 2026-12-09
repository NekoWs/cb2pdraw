# Probes: formula name scoping + user-local variables (spec v1.3 §6/§8)
# User-local r lowers to a cb_var let; later reads bind to it (petal-ring core, §6.3)
/particlex parameter flame 0 5 0 1 1 1 1 0 0 0 0 6.28 "r=2+0.5*sin(5*t);x=r*cos(t);y=r*sin(t)" 0.2
# Fixed constants pass through unassigned (no W-UNKNOWN-ID)
/particlex parameter flame 0 5 0 1 1 1 1 0 0 0 0 6.28 "x=PI*cos(t);y=TAU*sin(t);z=0.5*cos(E*t)" 0.2
# Builtin constant as write target lowers to cb_var_PI without a warning (§6.1)
/particlex parameter flame 0 5 0 1 1 1 1 0 0 0 0 6.28 "PI=3;x=PI" 0.2
# Never-assigned unknown read compiles to literal 0 and warns W-UNKNOWN-ID (§8)
/particlex parameter flame 0 5 0 1 1 1 1 0 0 0 0 6.28 "x=ghostVar" 0.2
# Rewrite of the same user name bumps the variable version (§6.3)
/particlex parameter flame 0 5 0 1 1 1 1 0 0 0 0 6.28 "u=1;x=0.3*u;u=2;y=0.3*u" 0.2