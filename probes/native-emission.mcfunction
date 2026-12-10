# Native scheduling, per-particle state, removal, group membership and conditional lowering.
particlex rgba-tick-parameter flame 0.0 0.0 0.0 0 0 0 0 1 'x=t;cr=t;alpha=0.81234' 0.25 2 12 'vy=t' 0.125
particleex conditional flame 0.0 0.0 0.0 1 1 1 1 0 0 0 2 4 2 'abs(y-(2*x*x+z))<0.4' 1 20 'a=a+dx;vy=a;destroy=t>=5'
particleex conditional flame ~ ~1 ~ 1 1 1 1 0 0 0 2 0 2 'r=x*x+z*z;r<=2' 1 20
particleex normal flame 0.0 0.0 0.0 0.12345 0.67891 1 0.91234 0 0 0 0 0 0 2 -1 'cr=cr/2;alpha=alpha-0.125' 1 'warm|烟'
particlex group remove 'warm|烟' null
