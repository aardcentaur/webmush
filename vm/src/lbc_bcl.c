// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions from lbc.c by Luiz Henrique de Figueiredo, which he placed in the
// public domain; his notice follows.

/*
* lbc.c
* big-number library for Lua 5.1 based on GNU bc-1.06 core library
* Luiz Henrique de Figueiredo <lhf@tecgraf.puc-rio.br>
* 04 Apr 2010 22:40:22
* This code is hereby placed in the public domain.
*/

/*
 * lbc_bcl.c -- MUSHclient's `bc` library (lbc.c's Lua interface: the same
 * functions, metamethods, results and errors) on bcl, the library form of
 * Gavin D. Howard's bc 7.1.0, in place of the GNU bc number code lbc.c is
 * written on.
 *
 * Kept from lbc.c: the names, Bnew, the shape of Bget (a Lua number or
 * string is converted in place, with the fallback for scientific notation),
 * Bdo1, each B* function's argument handling and results, the registration
 * table R and luaopen_bc.
 *
 * New here: the g_* layer, which gives bcl's numbers the behaviour of the
 * GNU number code as lbc.c uses it: the scale of each result, truncation,
 * the sign of zero ("-0" and "-0.00" exist there and not in bcl), parsing
 * and printing, and the cases that give an error or no result. It is written
 * against bcl's interface; no GNU code is in it.
 *
 * Where lbc.c's behaviour is undefined, this one is defined:
 *  - a zero base raised to a negative power raises "(bc) divide by zero in
 *    raise" (bcl refuses the division the GNU code goes on with);
 *  - a negative digit count (bc.digits(-1), bc.trunc(x, -1)) counts as
 *    zero; bc.digits still reports back the number it was given, as lbc.c's
 *    does;
 *  - a positive power whose exact result needs more fraction digits than a
 *    size_t can count raises "(bc) not enough memory".
 *
 * One bcl thread state and one context serve the whole module, so a number
 * made in one Lua state is valid in every other, and the digits setting is
 * one setting shared by every state, as it is in MUSHclient.
 *
 * Failures: bcl reports an error in the number it returns; it is raised as
 * a Lua error ("(bc) not enough memory" when bcl could not allocate). Each
 * B* function holds the bcl numbers it makes on the way in a scratch area
 * that is itself a Lua userdata, until they are handed to Lua as results or
 * freed. When a Lua error leaves a function early (out of memory, a bad
 * argument), the scratch area becomes garbage and its finalizer frees what
 * it still holds, so a failed calculation leaks nothing.
 */

#include <ctype.h>
#include <limits.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/types.h>

#include "bcl.h"

#include "lua.h"
#include "lauxlib.h"

#define MYNAME		"bc"
#define MYVERSION	MYNAME " library for " LUA_VERSION " / Apr 2010 / "\
			"based on bc 7.1.0"
#define MYTYPE		MYNAME " bignumber"
#define SCRATCHTYPE	MYNAME " scratch"

static int DIGITS=0;

/* the digit count as a scale: a negative count is zero */
static size_t scale_of(int n) { return n<0 ? 0 : (size_t)n; }
#define SCALE	scale_of(DIGITS)

/* ------------------------------------------------------------------ */
/* the number type: a bcl number plus the sign of zero.  GNU bc keeps a  */
/* sign on zero ("-0", "-0.00") in a few cases; bcl never does, so the   */
/* sign of a zero result is carried here.                                */

typedef struct { BclNumber n; int nz; } G;

static BclContext CTX=NULL;
static BclNumber ZERO, ONE, TWO;

/* ------------------------------------------------------------------ */
/* the scratch area of the call in progress                            */

#define SCRATCH_NUMS	24
#define SCRATCH_STRS	2

typedef struct
{
 int top;			/* the number of arguments the call was given */
 int n;
 BclNumber num[SCRATCH_NUMS];
 char *str[SCRATCH_STRS];
} Scratch;

/* The B* function running now. Each one sets it on entry and puts the
   previous value back on a normal return; a Lua error leaves it pointing at
   a dead area, which no code reads before the next entry sets it again. A
   finalizer written in Lua can run a B* function inside another one (during
   an allocation), which is why the previous value is put back. */
static Scratch *S=NULL;

static int Sgc(lua_State *L)
{
 Scratch *s=(Scratch*)luaL_checkudata(L,1,SCRATCHTYPE);
 int i;
 for (i=0; i<s->n; i++) bcl_num_free(s->num[i]);
 s->n=0;
 for (i=0; i<SCRATCH_STRS; i++) { free(s->str[i]); s->str[i]=NULL; }
 return 0;
}

/* Push a fresh scratch area above the arguments and make it current;
   returns the previous one. It stays on the stack, so that the collector
   cannot finalize it while the call is using it. Arguments are read only up
   to the count saved in it (Bget, Btrunc), so a missing argument is still
   "no value" in an error message, as in lbc.c, and never the scratch area. */
static Scratch *enter(lua_State *L)
{
 Scratch *prev=S, *s;
 int top=lua_gettop(L);
 s=(Scratch*)lua_newuserdata(L,sizeof(Scratch));
 memset(s,0,sizeof(Scratch));
 s->top=top;
 luaL_getmetatable(L,SCRATCHTYPE);
 lua_setmetatable(L,-2);
 S=s;
 return prev;
}

static void leave(Scratch *prev) { S=prev; }

static void g_fail(lua_State *L, BclError e)
{
 if (e==BCL_ERROR_FATAL_ALLOC_ERR) luaL_error(L,"(bc) not enough memory");
 luaL_error(L,"(bc) internal error %d",(int)e);
}

/* a new number from bcl: raise its error, else hold it in the scratch area */
static BclNumber K(lua_State *L, BclNumber r)
{
 BclError e=bcl_err(r);
 if (e!=BCL_ERROR_NONE) g_fail(L,e);
 if (S->n>=SCRATCH_NUMS)
 {
  bcl_num_free(r);
  luaL_error(L,"(bc) internal error: too many numbers in one call");
 }
 S->num[S->n++]=r;
 return r;
}

/* stop holding n (it is freed, or now belongs to a Lua value) */
static void unhold(BclNumber n)
{
 int i;
 for (i=S->n-1; i>=0; i--)
  if (S->num[i].i==n.i)
  {
   S->num[i]=S->num[--S->n];
   return;
  }
}

/* a malloc'd string held in the scratch area until it is freed */
static char *holdstr(lua_State *L, char *s)
{
 int i;
 if (s==NULL) luaL_error(L,"(bc) not enough memory");
 for (i=0; i<SCRATCH_STRS; i++)
  if (S->str[i]==NULL) { S->str[i]=s; return s; }
 free(s);
 luaL_error(L,"(bc) internal error: too many strings in one call");
 return NULL;
}

static void freestr(char *s)
{
 int i;
 for (i=0; i<SCRATCH_STRS; i++) if (S->str[i]==s) S->str[i]=NULL;
 free(s);
}

static void Kset(lua_State *L, BclError e)
{
 if (e!=BCL_ERROR_NONE) g_fail(L,e);
}

static void setscale(lua_State *L, BclNumber n, size_t s)
{
 if (bcl_num_scale(n)!=s) Kset(L,bcl_num_setScale(n,s));
}

static int iszero_n(BclNumber n) { return bcl_cmp(n,ZERO)==0; }

/* GNU sign: true for negative numbers and for a signed zero */
static int g_isneg(G a) { return a.nz || bcl_num_neg(a.n); }
static int g_iszero(G a) { return iszero_n(a.n); }
static size_t g_scale(G a) { return bcl_num_scale(a.n); }

/* make r a plain result: a zero result gets no sign unless asked */
static G mk(BclNumber r, int negzero)
{
 G g; g.n=r; g.nz=0;
 if (iszero_n(r)) { bcl_num_setNeg(r,0); g.nz=negzero; }
 return g;
}

static void g_free(G a) { unhold(a.n); bcl_num_free(a.n); }

static G g_dup(lua_State *L, G a)
{
 G g; g.n=K(L,bcl_dup(a.n)); g.nz=a.nz; return g;
}

#define MAX(a,b) ((a)>(b)?(a):(b))
#define MIN(a,b) ((a)<(b)?(a):(b))

/* addition and subtraction: the result scale is the larger operand scale,
   at least `scale`; a zero result is signed only when both operands carry
   the sign that the operation keeps */
static G g_add(lua_State *L, G a, G b, size_t scale)
{
 BclNumber r=K(L,bcl_add_keep(a.n,b.n));
 setscale(L,r,MAX(scale,MAX(g_scale(a),g_scale(b))));
 return mk(r, g_isneg(a)==g_isneg(b) ? g_isneg(a) : 0);
}

static G g_sub(lua_State *L, G a, G b, size_t scale)
{
 BclNumber r=K(L,bcl_sub_keep(a.n,b.n));
 setscale(L,r,MAX(scale,MAX(g_scale(a),g_scale(b))));
 return mk(r, g_isneg(a)!=g_isneg(b) ? g_isneg(a) : 0);
}

/* multiplication: scale min(sa+sb, max(scale, sa, sb)), truncated */
static G g_mul(lua_State *L, G a, G b, size_t scale)
{
 size_t sa=g_scale(a), sb=g_scale(b);
 size_t ps=MIN(sa+sb,MAX(scale,MAX(sa,sb)));
 BclNumber r;
 bcl_ctxt_setScale(CTX,scale);
 r=K(L,bcl_mul_keep(a.n,b.n));
 setscale(L,r,ps);
 return mk(r,0);
}

/* division: the result has exactly `scale` digits, truncated; nonzero
   return for division by zero */
static int g_div(lua_State *L, G a, G b, G *q, size_t scale)
{
 BclNumber r;
 if (g_iszero(b)) return -1;
 bcl_ctxt_setScale(CTX,scale);
 r=K(L,bcl_div_keep(a.n,b.n));
 setscale(L,r,scale);
 *q=mk(r,0);
 return 0;
}

/* quotient truncated to `scale` digits and remainder a - q*b, computed at
   max(sa, sb+scale) as the GNU code does */
static int g_divmod(lua_State *L, G a, G b, G *q, G *rem, size_t scale)
{
 G t, p;
 size_t rscale;
 if (g_iszero(b)) return -1;
 rscale=MAX(g_scale(a),g_scale(b)+scale);
 g_div(L,a,b,&t,scale);
 p=g_mul(L,t,b,rscale);
 *rem=g_sub(L,a,p,rscale);
 g_free(p);
 if (q) *q=t; else g_free(t);
 return 0;
}

/* printing ---------------------------------------------------------- */

/* GNU format: optional '-', the integer digits (a single 0 when there
   are none), then '.' and exactly `scale` digits if scale > 0. The string
   is held in the scratch area; free it with freestr. */
static char *g_tostr(lua_State *L, G a)
{
 size_t sc=g_scale(a);
 char *out;
 if (g_iszero(a))
 {
  size_t i=0;
  out=holdstr(L,malloc(sc+4));
  if (a.nz) out[i++]='-';
  out[i++]='0';
  if (sc>0) { out[i++]='.'; memset(out+i,'0',sc); i+=sc; }
  out[i]=0;
  return out;
 }
 return holdstr(L,bcl_string_keep(a.n));
}

static long g_num2long(lua_State *L, G a)
{
 char *s=g_tostr(L,a), *p=s;
 long long v=0;
 int neg=0, over=0;
 if (*p=='-') { neg=1; p++; }
 for (; isdigit((unsigned char)*p); p++)
 {
  v=v*10+(*p-'0');
  if (v>LONG_MAX) { over=1; break; }
 }
 freestr(s);
 if (over) return 0;
 return neg ? -(long)v : (long)v;
}

/* is the integer part zero? */
static int g_intzero(lua_State *L, G a)
{
 char *s=g_tostr(L,a), *p=s;
 int z;
 if (*p=='-') p++;
 z=(p[0]=='0' && (p[1]==0 || p[1]=='.'));
 freestr(s);
 return z;
}

/* GNU comparison: signs first (so -0 < 0), then magnitudes */
static int g_compare(G a, G b)
{
 int na=g_isneg(a), nb=g_isneg(b);
 ssize_t c;
 if (na!=nb) return na ? -1 : 1;
 c=bcl_cmp(a.n,b.n);
 return c<0 ? -1 : c>0 ? 1 : 0;
}

/* power -------------------------------------------------------------- */

static G g_one(lua_State *L) { G g; g.n=K(L,bcl_dup(ONE)); g.nz=0; return g; }

static G g_raise(lua_State *L, G a, G b, size_t scale)
{
 long e;
 int neg;
 size_t sa=g_scale(a), rscale;
 G p, r;
 if (g_scale(b)!=0) luaL_error(L,"(bc) non-zero scale in exponent");
 e=g_num2long(L,b);
 if (e==0 && !g_intzero(L,b)) luaL_error(L,"(bc) exponent too large in raise");
 if (e==0) return g_one(L);
 neg=(e<0);
 if (neg) e=-e;
 if (neg) rscale=scale;
 else
 {
  unsigned long long full=(unsigned long long)sa*(unsigned long long)e;
  size_t m=MAX(scale,sa);
  rscale=(full<m) ? (size_t)full : m;
 }
 if (e==1 && !neg) return g_dup(L,a);
 /* the exact power: bcl truncates a positive power to
    min(sa*e, max(scale, sa)), so ask for scale sa*e */
 if ((unsigned long long)sa*(unsigned long long)e>(unsigned long long)SIZE_MAX)
  luaL_error(L,"(bc) not enough memory");
 {
  BclNumber en=K(L,bcl_bigdig2num((BclBigDig)e));
  BclNumber pn;
  bcl_ctxt_setScale(CTX,sa*(size_t)e);
  pn=bcl_pow_keep(a.n,en);
  unhold(en); bcl_num_free(en);
  p.n=K(L,pn);
  p.nz=0;
 }
 if (iszero_n(p.n))
  bcl_num_setNeg(p.n,0);
 if (!neg)
 {
  int pneg=bcl_num_neg(p.n);
  setscale(L,p.n,rscale);
  return mk(p.n,pneg);		/* a truncated negative power keeps its sign */
 }
 if (g_iszero(p))
 {
  g_free(p);
  luaL_error(L,"(bc) divide by zero in raise");
 }
 {
  G one; one.n=ONE; one.nz=0;
  g_div(L,one,p,&r,rscale);
 }
 g_free(p);
 return r;
}

static int g_raisemod(lua_State *L, G base, G expo, G mod, G *res, size_t scale)
{
 G power, exponent, temp, parity, t2, two;
 size_t rscale;
 if (g_iszero(mod)) return -1;
 if (g_isneg(expo)) return -1;
 if (g_scale(base)!=0) luaL_error(L,"(bc) non-zero scale in base");
 if (g_scale(expo)!=0) luaL_error(L,"(bc) non-zero scale in exponent");
 if (g_scale(mod)!=0) luaL_error(L,"(bc) non-zero scale in modulus");
 two.n=TWO; two.nz=0;
 power=g_dup(L,base);
 exponent=g_dup(L,expo);
 temp=g_one(L);
 rscale=MAX(scale,g_scale(base));
 while (!g_iszero(exponent))
 {
  G q;
  g_divmod(L,exponent,two,&q,&parity,0);
  g_free(exponent); exponent=q;
  if (!g_iszero(parity))
  {
   t2=g_mul(L,temp,power,rscale); g_free(temp);
   g_divmod(L,t2,mod,NULL,&temp,scale); g_free(t2);
  }
  g_free(parity);
  t2=g_mul(L,power,power,rscale); g_free(power);
  g_divmod(L,t2,mod,NULL,&power,scale); g_free(t2);
 }
 g_free(power);
 g_free(exponent);
 *res=temp;
 return 0;
}

/* square root: none for negative numbers (and for -0, which compares less
   than 0); 0 and 1 come back with scale 0; otherwise max(scale, sa) digits */
static int g_sqrt(lua_State *L, G a, G *res, size_t scale)
{
 G z, one;
 int c;
 size_t rscale;
 BclNumber r;
 z.n=ZERO; z.nz=0; one.n=ONE; one.nz=0;
 c=g_compare(a,z);
 if (c<0) return 0;
 if (c==0) { res->n=K(L,bcl_dup(ZERO)); res->nz=0; return 1; }
 if (g_compare(a,one)==0) { *res=g_one(L); return 1; }
 rscale=MAX(scale,g_scale(a));
 bcl_ctxt_setScale(CTX,rscale);
 r=K(L,bcl_sqrt_keep(a.n));
 setscale(L,r,rscale);
 *res=mk(r,0);
 return 1;
}

/* string to number, GNU rules: optional sign, digits, optional point and
   digits, nothing else; anything else is 0. The fraction is truncated to
   `scale` digits. A negative number that truncates to zero keeps its
   sign. Leading zeros are skipped before digits are counted, so "0" and
   "-0" have no digits and give an unsigned 0 like any malformed string. */
static G g_str2num(lua_State *L, const char *str, size_t scale)
{
 const char *p=str, *ip, *fp;
 size_t ni=0, nf=0, i;
 int neg=0;
 char *buf;
 BclNumber n;
 G g;
 if (*p=='+' || *p=='-') { neg=(*p=='-'); p++; }
 while (*p=='0') p++;
 ip=p;
 while (isdigit((unsigned char)*p)) p++, ni++;
 if (*p=='.') p++;
 fp=p;
 while (isdigit((unsigned char)*p)) p++, nf++;
 if (*p!='\0' || ni+nf==0)	/* "0" itself counts as no digits */
 {
  g.n=K(L,bcl_dup(ZERO)); g.nz=0;
  return g;
 }
 nf=MIN(nf,scale);
 buf=malloc(ni+nf+3);
 if (buf==NULL) luaL_error(L,"(bc) not enough memory");
 i=0;
 if (ni==0) buf[i++]='0';
 else { memcpy(buf+i,ip,ni); i+=ni; }
 if (nf>0) { buf[i++]='.'; memcpy(buf+i,fp,nf); i+=nf; }
 buf[i]=0;
 bcl_ctxt_setScale(CTX,0);
 n=bcl_parse(buf);
 free(buf);
 g.n=K(L,n);
 setscale(L,g.n,nf);
 if (neg && !iszero_n(g.n)) bcl_num_setNeg(g.n,1);
 g.nz=(neg && iszero_n(g.n));
 return g;
}

static G g_int2num(lua_State *L, int v)
{
 char buf[32];
 G g;
 int neg=v<0;
 unsigned long long u=neg ? (unsigned long long)(-(long long)v) : (unsigned long long)v;
 sprintf(buf,"%llu",u);
 bcl_ctxt_setScale(CTX,0);
 g.n=K(L,bcl_parse(buf));
 if (neg && !iszero_n(g.n)) bcl_num_setNeg(g.n,1);
 g.nz=0;
 return g;
}

/* ------------------------------------------------------------------ */
/* the Lua binding (lbc.c's, with the number calls replaced)           */

/* push x as a Lua value; from then on the value owns the number */
static void Bnew(lua_State *L, G x)
{
 G *u=(G*)lua_newuserdata(L,sizeof(G));
 *u=x;
 luaL_getmetatable(L,MYTYPE);
 lua_setmetatable(L,-2);
 unhold(x.n);
}

static G Bget(lua_State *L, int i)
{
 switch (i>S->top ? LUA_TNONE : lua_type(L,i))
 {
  case LUA_TNUMBER:
  case LUA_TSTRING:
  {
   G x;
   const char *s=lua_tostring(L,i);
   for (; isspace((unsigned char)*s); s++);	/* the GNU parser chokes on spaces */
   x=g_str2num(L,s,SCALE);
   if (g_iszero(x))			/* and on sci notation */
   {
	const char *t=strchr(s,'e');
	if (t==NULL) t=strchr(s,'E');
	if (t!=NULL)
	{
		G y,n,yy,xx;
		size_t len=(size_t)(t-s);
		char *head=holdstr(L,malloc(len+1));
		memcpy(head,s,len); head[len]=0;
		g_free(x);
		x=g_str2num(L,head,SCALE);
		freestr(head);
		y=g_int2num(L,10);
		n=g_int2num(L,atoi(t+1));
		yy=g_raise(L,y,n,SCALE);
		xx=g_mul(L,x,yy,SCALE);
		g_free(y); g_free(n); g_free(yy); g_free(x);
		x=xx;
	}
   }
   Bnew(L,x);
   lua_replace(L,i);
   return x;
  }
  case LUA_TNONE:			/* luaL_checkudata's own message */
   luaL_argerror(L,i,lua_pushfstring(L,"%s expected, got %s",MYTYPE,"no value"));
   /* not reached */
  default:
   return *((G*)luaL_checkudata(L,i,MYTYPE));
 }
}

typedef G (*BinOp)(lua_State *L, G a, G b, size_t scale);

static int Bdo1(lua_State *L, BinOp f)
{
 Scratch *prev=enter(L);
 G a=Bget(L,1);
 G b=Bget(L,2);
 Bnew(L,f(L,a,b,SCALE));
 leave(prev);
 return 1;
}

static int Bdigits(lua_State *L)		/** digits([n]) */
{
 lua_pushinteger(L,DIGITS);
 DIGITS=luaL_optint(L,1,DIGITS);
 return 1;
}

/* push the string form of argument 1 */
static void pushstring1(lua_State *L)
{
 G a=Bget(L,1);
 char *s=g_tostr(L,a);
 lua_pushstring(L,s);
 freestr(s);
}

static int Btostring(lua_State *L)		/** tostring(x) */
{
 Scratch *prev=enter(L);
 pushstring1(L);
 leave(prev);
 return 1;
}

static int Btonumber(lua_State *L)		/** tonumber(x) */
{
 Scratch *prev=enter(L);
 pushstring1(L);
 lua_pushnumber(L,lua_tonumber(L,-1));
 leave(prev);
 return 1;
}

static int Biszero(lua_State *L)		/** iszero(x) */
{
 Scratch *prev=enter(L);
 G a=Bget(L,1);
 lua_pushboolean(L,g_iszero(a));
 leave(prev);
 return 1;
}

static int Bisneg(lua_State *L)			/** isneg(x) */
{
 Scratch *prev=enter(L);
 G a=Bget(L,1);
 lua_pushboolean(L,g_isneg(a));
 leave(prev);
 return 1;
}

static int Bnumber(lua_State *L)		/** number(x) */
{
 Scratch *prev=enter(L);
 Bget(L,1);
 lua_settop(L,1);
 leave(prev);
 return 1;
}

static int Bcompare(lua_State *L)		/** compare(x,y) */
{
 Scratch *prev=enter(L);
 G a=Bget(L,1);
 G b=Bget(L,2);
 lua_pushinteger(L,g_compare(a,b));
 leave(prev);
 return 1;
}

static int Beq(lua_State *L)
{
 Scratch *prev=enter(L);
 G a=Bget(L,1);
 G b=Bget(L,2);
 lua_pushboolean(L,g_compare(a,b)==0);
 leave(prev);
 return 1;
}

static int Blt(lua_State *L)
{
 Scratch *prev=enter(L);
 G a=Bget(L,1);
 G b=Bget(L,2);
 lua_pushboolean(L,g_compare(a,b)<0);
 leave(prev);
 return 1;
}

static int Badd(lua_State *L)			/** add(x,y) */
{
 return Bdo1(L,g_add);
}

static int Bsub(lua_State *L)			/** sub(x,y) */
{
 return Bdo1(L,g_sub);
}

static int Bmul(lua_State *L)			/** mul(x,y) */
{
 return Bdo1(L,g_mul);
}

static int Bpow(lua_State *L)			/** pow(x,y) */
{
 return Bdo1(L,g_raise);
}

static int Bdiv(lua_State *L)			/** div(x,y) */
{
 Scratch *prev=enter(L);
 G a=Bget(L,1);
 G b=Bget(L,2);
 G c;
 if (g_div(L,a,b,&c,SCALE)!=0) { leave(prev); return 0; }
 Bnew(L,c);
 leave(prev);
 return 1;
}

static int Bmod(lua_State *L)			/** mod(x,y) */
{
 Scratch *prev=enter(L);
 G a=Bget(L,1);
 G b=Bget(L,2);
 G c;
 if (g_divmod(L,a,b,NULL,&c,0)!=0) { leave(prev); return 0; }
 Bnew(L,c);
 leave(prev);
 return 1;
}

static int Bdivmod(lua_State *L)		/** divmod(x,y) */
{
 Scratch *prev=enter(L);
 G a=Bget(L,1);
 G b=Bget(L,2);
 G q, r;
 if (g_divmod(L,a,b,&q,&r,0)!=0) { leave(prev); return 0; }
 Bnew(L,q);
 Bnew(L,r);
 leave(prev);
 return 2;
}

static int Bgc(lua_State *L)
{
 G *x=(G*)luaL_checkudata(L,1,MYTYPE);
 bcl_num_free(x->n);
 lua_pushnil(L);
 lua_setmetatable(L,1);
 return 0;
}

static int Bneg(lua_State *L)			/** neg(x) */
{
 Scratch *prev=enter(L);
 G a;
 G b=Bget(L,1);
 a.n=ZERO; a.nz=0;
 Bnew(L,g_sub(L,a,b,SCALE));
 leave(prev);
 return 1;
}

static int Btrunc(lua_State *L)			/** trunc(x,[n]) */
{
 Scratch *prev=enter(L);
 G a=Bget(L,1);
 G one, c;
 size_t n=scale_of(S->top>=2 ? luaL_optint(L,2,0) : 0);
 one.n=ONE; one.nz=0;
 g_div(L,a,one,&c,n);
 Bnew(L,c);
 leave(prev);
 return 1;
}

static int Bpowmod(lua_State *L)		/** powmod(x,y,m) */
{
 Scratch *prev=enter(L);
 G a=Bget(L,1);
 G k=Bget(L,2);
 G m=Bget(L,3);
 G c;
 if (g_raisemod(L,a,k,m,&c,0)!=0) { leave(prev); return 0; }
 Bnew(L,c);
 leave(prev);
 return 1;
}

static int Bsqrt(lua_State *L)			/** sqrt(x) */
{
 Scratch *prev=enter(L);
 G a=Bget(L,1);
 G z, b, c;
 int ok;
 z.n=ZERO; z.nz=0;
 b=g_add(L,a,z,SCALE);		/* as lbc.c: x+0 first (drops the sign of -0, pads to digits) */
 ok=g_sqrt(L,b,&c,SCALE);
 g_free(b);
 if (!ok) { leave(prev); return 0; }
 Bnew(L,c);
 leave(prev);
 return 1;
}

static const luaL_Reg R[] =
{
	{ "__add",	Badd	},		/** __add(x,y) */
	{ "__div",	Bdiv	},		/** __div(x,y) */
	{ "__eq",	Beq	},		/** __eq(x,y) */
	{ "__gc",	Bgc	},
	{ "__lt",	Blt	},		/** __lt(x,y) */
	{ "__mod",	Bmod	},		/** __mod(x,y) */
	{ "__mul",	Bmul	},		/** __mul(x,y) */
	{ "__pow",	Bpow	},		/** __pow(x,y) */
	{ "__sub",	Bsub	},		/** __sub(x,y) */
	{ "__tostring",	Btostring},		/** __tostring(x) */
	{ "__unm",	Bneg	},		/** __unm(x) */
	{ "add",	Badd	},
	{ "compare",	Bcompare},
	{ "digits",	Bdigits	},
	{ "div",	Bdiv	},
	{ "divmod",	Bdivmod	},
	{ "isneg",	Bisneg	},
	{ "iszero",	Biszero	},
	{ "mod",	Bmod	},
	{ "mul",	Bmul	},
	{ "neg",	Bneg	},
	{ "number",	Bnumber	},
	{ "pow",	Bpow	},
	{ "powmod",	Bpowmod	},
	{ "sqrt",	Bsqrt	},
	{ "sub",	Bsub	},
	{ "tonumber",	Btonumber},
	{ "tostring",	Btostring},
	{ "trunc",	Btrunc	},
	{ NULL,		NULL	}
};

/* one bcl thread state and one context for the whole module, made by the
   first state that opens the library: numbers are then valid in every Lua
   state, as GNU bc's are. Never freed: they live as long as the module. */
static void bc_start(lua_State *L)
{
 BclNumber z, o, t;
 if (CTX!=NULL) return;
 if (bcl_start()!=BCL_ERROR_NONE || bcl_init()!=BCL_ERROR_NONE)
  luaL_error(L,"(bc) cannot start bcl");
 bcl_setLeadingZeroes(1);
 bcl_setAbortOnFatalError(0);
 CTX=bcl_ctxt_create();
 if (CTX==NULL || bcl_pushContext(CTX)!=BCL_ERROR_NONE)
 {
  CTX=NULL;
  luaL_error(L,"(bc) cannot start bcl");
 }
 z=bcl_parse("0"); o=bcl_parse("1"); t=bcl_parse("2");
 if (bcl_err(z)!=BCL_ERROR_NONE || bcl_err(o)!=BCL_ERROR_NONE || bcl_err(t)!=BCL_ERROR_NONE)
 {
  CTX=NULL;
  luaL_error(L,"(bc) cannot start bcl");
 }
 ZERO=z; ONE=o; TWO=t;
}

LUALIB_API int luaopen_bc(lua_State *L)
{
 bc_start(L);
 luaL_newmetatable(L,SCRATCHTYPE);
 lua_pushcfunction(L,Sgc);
 lua_setfield(L,-2,"__gc");
 lua_pop(L,1);
 luaL_newmetatable(L,MYTYPE);
 lua_setglobal(L,MYNAME);
 luaL_register(L,MYNAME,R);
 lua_pushliteral(L,"version");			/** version */
 lua_pushliteral(L,MYVERSION);
 lua_settable(L,-3);
 lua_pushliteral(L,"__index");
 lua_pushvalue(L,-2);
 lua_settable(L,-3);
 return 1;
}
