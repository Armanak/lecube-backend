// LE CUBE - Backend API
// Node.js + Express + Strava OAuth + Stripe

require("dotenv").config();

const express = require("express");
const cors = require("cors");
const session = require("express-session");
const axios = require("axios");
const Stripe = require("stripe");

const app = express();
const PORT = process.env.PORT || 3001;
const stripe = Stripe(process.env.STRIPE_SECRET_KEY || "");

const { createClient } = require('@supabase/supabase-js');
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);

// Config Strava
const STRAVA_CLIENT_ID     = process.env.STRAVA_CLIENT_ID     || "220517";
const STRAVA_CLIENT_SECRET = process.env.STRAVA_CLIENT_SECRET || "";
const STRAVA_REDIRECT_URI  = process.env.STRAVA_REDIRECT_URI  || "http://localhost:3001/auth/strava/callback";
const STRAVA_AUTH_URL = "https://www.strava.com/oauth/authorize" +
  "?client_id=" + STRAVA_CLIENT_ID +
  "&response_type=code" +
  "&redirect_uri=" + encodeURIComponent(STRAVA_REDIRECT_URI) +
  "&approval_prompt=force" +
  "&scope=activity:read_all";

const FRONTEND_URL     = process.env.FRONTEND_URL     || "http://localhost:3000";
const STRIPE_PRICE_ID  = process.env.STRIPE_PRICE_ID  || "";
const STRIPE_WH_SECRET = process.env.STRIPE_WEBHOOK_SECRET || "";

// Calcul XP (identique au frontend)
function calcXP(km) {
  var base = km * 100;
  var mult = 1.0;
  if      (km > 20) mult = 2.0;
  else if (km > 10) mult = 1.8;
  else if (km > 5)  mult = 1.5;
  return Math.round(base * mult);
}

// Base de donnees en memoire (remplacer par une vraie DB en production)
async function getUser(userId) {
  const { data, error } = await supabase.from('users').select('*').eq('id', userId).single();
  return error ? null : data;
}

async function saveUser(userId, data) {
  const { data: updated, error } = await supabase
    .from('users')
    .upsert({ id: userId, ...data }, { onConflict: 'id' })
    .select()
    .single();
  if (error) console.error('DB save error:', error);
  return updated;
}

// Refresh token Strava si expire
async function getValidToken(userId) {
  var user = getUser(userId);
  if (!user || !user.strava) throw new Error("Pas de token Strava");
  if (Date.now() / 1000 < user.strava.expiresAt - 300) return user.strava.accessToken;

  var resp = await axios.post("https://www.strava.com/oauth/token", {
    client_id:     STRAVA_CLIENT_ID,
    client_secret: STRAVA_CLIENT_SECRET,
    refresh_token: user.strava.refreshToken,
    grant_type:    "refresh_token"
  });

  saveUser(userId, {
    strava: {
      accessToken:  resp.data.access_token,
      refreshToken: resp.data.refresh_token,
      expiresAt:    resp.data.expires_at
    }
  });
  return resp.data.access_token;
}

// Middlewares
app.use("/api/stripe/webhook", express.raw({ type: "application/json" }));
app.use(cors({ origin: FRONTEND_URL, credentials: true }));
app.use(express.json());
app.use(session({
  secret: process.env.SESSION_SECRET || "lecube-secret",
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    secure:   process.env.NODE_ENV === "production",  // passer a true en production avec HTTPS
    maxAge:   30 * 24 * 60 * 60 * 1000
  }
}));

function requireAuth(req, res, next) {
  if (!req.session || !req.session.userId) {
    return res.status(401).json({ error: "Non connecte" });
  }
  next();
}

// =============================================
// ROUTES STRAVA
// =============================================

// Redirige l'utilisateur vers Strava pour connexion
app.get("/auth/strava", function(req, res) {
  res.redirect(STRAVA_AUTH_URL);
});

// Strava renvoie l'utilisateur ici apres connexion
app.get("/auth/strava/callback", async function(req, res) {
  var code  = req.query.code;
  var error = req.query.error;

  if (error || !code) {
    return res.redirect(FRONTEND_URL + "?error=strava_denied");
  }

  try {
    var resp = await axios.post("https://www.strava.com/oauth/token", {
      client_id:     STRAVA_CLIENT_ID,
      client_secret: STRAVA_CLIENT_SECRET,
      code:          code,
      grant_type:    "authorization_code"
    });

    var athlete = resp.data.athlete;
    var userId  = "strava_" + athlete.id;

    saveUser(userId, {
      userId:          userId,
      stravaAthleteId: athlete.id,
      firstName:       athlete.firstname,
      lastName:        athlete.lastname,
      avatar:          athlete.profile_medium || "",
      strava: {
        accessToken:  resp.data.access_token,
        refreshToken: resp.data.refresh_token,
        expiresAt:    resp.data.expires_at
      },
      hasPass:    getUser(userId) ? getUser(userId).hasPass : false,
      connectedAt: Date.now()
    });

    req.session.userId = userId;
    console.log("Connecte :", athlete.firstname, athlete.lastname);
    res.redirect(FRONTEND_URL + "?auth=success");

  } catch(err) {
    console.error("Erreur Strava OAuth :", err.message);
    res.redirect(FRONTEND_URL + "?error=strava_error");
  }
});

// Deconnexion
app.post("/auth/logout", function(req, res) {
  req.session.destroy(function() {
    res.clearCookie("connect.sid");
    res.json({ ok: true });
  });
});

// =============================================
// ROUTES API UTILISATEUR
// =============================================

// Profil de l'utilisateur connecte
app.get("/api/me", requireAuth, function(req, res) {
  var user = getUser(req.session.userId);
  if (!user) return res.status(404).json({ error: "Utilisateur introuvable" });
  var safe = Object.assign({}, user);
  delete safe.strava;
  res.json(safe);
});

// Activites Strava (courses uniquement)
app.get("/api/activities", requireAuth, async function(req, res) {
  try {
    var token = await getValidToken(req.session.userId);
    var after = Math.floor(Date.now() / 1000) - 49 * 24 * 3600;

    var resp = await axios.get("https://www.strava.com/api/v3/athlete/activities", {
      headers: { Authorization: "Bearer " + token },
      params:  { after: after, per_page: 100 }
    });

    // On garde UNIQUEMENT les courses a pied
    var runs = resp.data
      .filter(function(a) { return a.type === "Run" || a.sport_type === "Run"; })
      .map(function(a) {
        var km = parseFloat((a.distance / 1000).toFixed(2));
        return {
          id:          String(a.id),
          name:        a.name,
          km:          km,
          xp:          calcXP(km),
          multiplier:  km > 20 ? 2.0 : km > 10 ? 1.8 : km > 5 ? 1.5 : 1.0,
          date:        a.start_date_local,
          duration:    a.moving_time,
          elevation:   a.total_elevation_gain || 0,
          heartrate:   a.average_heartrate || null,
          stravaUrl:   "https://www.strava.com/activities/" + a.id
        };
      })
      .sort(function(a, b) { return new Date(b.date) - new Date(a.date); });

    // Activites ignorees (pas des courses)
    var ignored = resp.data
      .filter(function(a) { return a.type !== "Run" && a.sport_type !== "Run"; })
      .map(function(a) { return { id: String(a.id), name: a.name, type: a.type, km: parseFloat((a.distance/1000).toFixed(2)) }; });

    var totalKm = runs.reduce(function(s, r) { return s + r.km; }, 0);
    var totalXp = runs.reduce(function(s, r) { return s + r.xp; }, 0);

    res.json({
      runs:    runs,
      ignored: ignored,
      stats:   { totalKm: parseFloat(totalKm.toFixed(2)), totalXp: totalXp, totalRuns: runs.length }
    });

  } catch(err) {
    if (err.response && err.response.status === 429) {
      return res.status(429).json({ error: "Limite Strava atteinte (100 req/15min)" });
    }
    console.error("Erreur activites :", err.message);
    res.status(500).json({ error: "Impossible de recuperer les activites" });
  }
});

// =============================================
// ROUTES STRIPE
// =============================================

// Cree une session de paiement Stripe
app.post("/api/stripe/checkout", requireAuth, async function(req, res) {
  var user = getUser(req.session.userId);
  if (user && user.hasPass) {
    return res.status(400).json({ error: "Lifepass deja actif !" });
  }

  try {
    var checkoutSession = await stripe.checkout.sessions.create({
      payment_method_types: ["card"],
      line_items: [{ price: STRIPE_PRICE_ID, quantity: 1 }],
      mode:       "payment",
      locale:     "fr",
      metadata:   { userId: req.session.userId },
      success_url: FRONTEND_URL + "?payment=success&session_id={CHECKOUT_SESSION_ID}",
      cancel_url:  FRONTEND_URL + "?payment=cancelled"
    });

    console.log("Session Stripe creee pour", req.session.userId);
    res.json({ url: checkoutSession.url });

  } catch(err) {
    console.error("Erreur Stripe :", err.message);
    res.status(500).json({ error: "Erreur paiement : " + err.message });
  }
});

// Webhook Stripe - active le Lifepass apres paiement confirme
app.post("/api/stripe/webhook", function(req, res) {
  if (!STRIPE_WH_SECRET) {
    return res.json({ received: true });
  }

  var event;
  try {
    event = stripe.webhooks.constructEvent(req.body, req.headers["stripe-signature"], STRIPE_WH_SECRET);
  } catch(err) {
    return res.status(400).send("Webhook error: " + err.message);
  }

  if (event.type === "checkout.session.completed") {
    var userId = event.data.object.metadata && event.data.object.metadata.userId;
    if (userId) {
      saveUser(userId, { hasPass: true, passActivatedAt: Date.now() });
      console.log("Lifepass active pour", userId);
    }
  }

  res.json({ received: true });
});

// Verifie un paiement apres redirect Stripe
app.get("/api/stripe/verify", requireAuth, async function(req, res) {
  var sessionId = req.query.session_id;
  if (!sessionId) return res.status(400).json({ error: "session_id manquant" });

  try {
    var stripeSession = await stripe.checkout.sessions.retrieve(sessionId);
    if (stripeSession.payment_status === "paid") {
      var userId = stripeSession.metadata && stripeSession.metadata.userId;
      if (userId === req.session.userId) {
        saveUser(userId, { hasPass: true, passActivatedAt: Date.now() });
        return res.json({ paid: true, hasPass: true });
      }
    }
    res.json({ paid: false });
  } catch(err) {
    res.status(500).json({ error: "Erreur verification" });
  }
});

// Sante du serveur
app.get("/health", function(req, res) {
  res.json({ status: "ok", service: "Le Cube Backend", port: PORT });
});

// Demarrage
app.listen(PORT, function() {
  console.log("");
  console.log("================================");
  console.log("  LE CUBE - Backend demarre !");
  console.log("  Port : " + PORT);
  console.log("  Strava ID : " + STRAVA_CLIENT_ID);
  console.log("  Stripe : " + (process.env.STRIPE_SECRET_KEY ? "OK" : "CLE MANQUANTE"));
  console.log("================================");
  console.log("");
});
