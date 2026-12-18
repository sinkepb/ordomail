// Panneau Rappels & SMS — backoffice OrdoMail Business (05/09/2026).
// SMS réel depuis le 11/09/2026 (sender OVH "SISEO" validé) — ce panneau
// garde son objectif d'origine (visibilité sur le volume avant que ça
// devienne une facture, retour direct de l'utilisateur : "le coût
// supplémentaire des sms que je ne peux maîtriser") mais suit désormais
// aussi le quota mensuel Performance (100 SMS inclus, dépassement facturé
// automatiquement en fin de mois — voir facturer-depassement-sms et
// _shared/smsQuota.ts) via admin_sms_consommation, en plus des tendances
// réseau d'admin_rappels_metrics (qui exclut déjà les envois de test par
// email du comptage, meta.canal === "email_test").
//
// Fusionné avec l'ancien RappelsDetailAdmin.jsx (17/12/2026, demande
// titulaire : les indicateurs n'étaient pas assez lisibles et le sélecteur de
// pharmacie devait piloter la répartition par statut/choix, pas seulement le
// tableau de détail tout en bas). Un seul sélecteur de pharmacie, placé
// au-dessus des répartitions : à vide, elles restent globales (toutes
// pharmacies) ; une fois une pharmacie choisie, elles sont recalculées côté
// client à partir du détail déjà chargé pour cette pharmacie (admin_rappels_detail
// renvoie déjà choix_patient — aucun nouvel appel serveur nécessaire).
import { callSecureDataAdmin } from "../lib/supabase/adminApi.js";
import { useState, useEffect, useMemo } from "react";
import { PaginationControls } from "./PaginationControls.jsx";
import { STATUT_INFO, CHOIX_LABEL } from "./rappels/rappelsConstants.js";

const PLAN_LABEL = { starter: "Essentiel", standard: "Fluidité", pro: "Performance" };

function formatDate(iso) {
  return iso ? new Date(iso).toLocaleString("fr-FR", { dateStyle: "short", timeStyle: "short" }) : "—";
}
function formatJour(iso) {
  return iso ? new Date(iso).toLocaleDateString("fr-FR") : "—";
}

// Répartitions par statut / par choix patient (26/09/2026) — simple barre de
// proportion, pas de librairie de graphiques pour un besoin aussi ponctuel.
// Composant statique (hors du corps de RappelsMetricsAdmin) — un composant
// recréé à chaque rendu perd son état/DOM à chaque fois (react-hooks/static-components).
const STATUT_LABEL = { en_attente: "En attente", sms_envoye: "SMS envoyé", a_appeler: "À appeler", a_traiter: "À traiter", prepare: "Préparé", termine: "Terminé" };
const STATUT_COLOR = { en_attente: "#818cf8", sms_envoye: "#60a5fa", a_appeler: "#eab308", a_traiter: "#f87171", prepare: "#fb923c", termine: "#4ade80" };
const CHOIX_LABEL_COURT = { tout_renouveler: "Tout renouvelé", rien: "Rien pris", partiel: "Renouvellement partiel" };
const CHOIX_COLOR = { tout_renouveler: "#4ade80", rien: "#f87171", partiel: "#fbbf24" };
function Breakdown({ title, counts, labels, colors }) {
  const total = Object.values(counts || {}).reduce((a, b) => a + b, 0);
  return (
    <div style={{ background:"#1e293b", border:"1px solid #334155", borderRadius:12, padding:"14px 16px" }}>
      <div style={{ fontSize:12, fontWeight:700, color:"#94a3b8", marginBottom:10, textTransform:"uppercase", letterSpacing:0.5 }}>{title}</div>
      {total === 0 && <div style={{ fontSize:12.5, color:"#64748b" }}>Aucune donnée sur la période.</div>}
      {total > 0 && Object.entries(counts).map(([key, count]) => {
        const pct = Math.round((count / total) * 100);
        return (
          <div key={key} style={{ marginBottom:8 }}>
            <div style={{ display:"flex", justifyContent:"space-between", fontSize:12, marginBottom:3 }}>
              <span style={{ color:"#e2e8f0" }}>{labels[key] || key}</span>
              <span style={{ color:"#94a3b8", fontVariantNumeric:"tabular-nums" }}>{count} · {pct}%</span>
            </div>
            <div style={{ height:6, borderRadius:20, background:"#334155", overflow:"hidden" }}>
              <div style={{ height:"100%", width:`${pct}%`, background: colors[key] || "#64748b", borderRadius:20 }} />
            </div>
          </div>
        );
      })}
    </div>
  );
}

const th = { padding:"8px 10px", textAlign:"left", color:"#94a3b8", fontWeight:700, fontSize:11, textTransform:"uppercase", letterSpacing:0.3, borderBottom:"1px solid #334155", whiteSpace:"nowrap" };
const td = { padding:"8px 10px", borderBottom:"1px solid #334155", fontSize:12.5, color:"#e2e8f0", verticalAlign:"top" };

function Table({ children }) {
  return (
    <div style={{ overflowX:"auto", background:"#1e293b", border:"1px solid #334155", borderRadius:12 }}>
      <table style={{ width:"100%", borderCollapse:"collapse" }}>{children}</table>
    </div>
  );
}

function StatutBadge({ statut }) {
  const info = STATUT_INFO[statut] || STATUT_INFO.en_attente;
  return <span style={{ fontWeight:700, padding:"2px 8px", borderRadius:12, background:info.bg, color:info.fg, whiteSpace:"nowrap", fontSize:11.5 }}>{info.label}</span>;
}

// Seuils de bascule en "à appeler" (voir supabase/functions/_shared/rappelLogic.ts
// SMS_ECHEC_MAX/RELANCE_DELAI_JOURS/ESCALADE_DELAI_JOURS) — dupliqués ici en
// commentaire uniquement, pour que l'explication affichée reste synchronisée
// si ces constantes changent côté backend.
const SMS_ECHEC_MAX = 3;
const RELANCE_DELAI_JOURS = 3;
const ESCALADE_DELAI_JOURS = 3;

// Distingue les 3 raisons possibles d'un passage en "à appeler" (17/12/2026,
// demande titulaire : savoir en un coup d'œil si c'est un numéro fixe, un
// échec technique ou un silence patient, pour décider d'appeler ou de relancer).
function diagnosticAppeler(rappel) {
  if (rappel.statut !== "a_appeler") return null;
  if (rappel.mode_contact === "appel") {
    return {
      cas: 1,
      titre: "Cas 1 — Numéro fixe, jamais de SMS tenté",
      detail: "Le numéro a été détecté comme fixe (ou 09/box) à la création du rappel : aucun SMS n'a été envoyé, ce patient doit être appelé directement.",
    };
  }
  const echecs = rappel.sms_echecs_consecutifs || 0;
  if (echecs >= SMS_ECHEC_MAX) {
    return {
      cas: 2,
      titre: "Cas 2 — Échecs d'envoi SMS répétés",
      detail: `${echecs} échec${echecs > 1 ? "s" : ""} d'envoi consécutif${echecs > 1 ? "s" : ""} (seuil : ${SMS_ECHEC_MAX}) — numéro probablement invalide ou injoignable par SMS.`,
    };
  }
  return {
    cas: 3,
    titre: "Cas 3 — Silence du patient",
    detail: `SMS envoyé, relancé après ${RELANCE_DELAI_JOURS} jours sans réponse, puis passé à appeler après ${ESCALADE_DELAI_JOURS} jours supplémentaires sans réponse à la relance.`,
  };
}

const CAS_COLOR = { 1: "#60a5fa", 2: "#f87171", 3: "#eab308" };

// Détail complet d'un rappel au clic sur une ligne (17/12/2026) — expose les
// champs absents du tableau (mode_contact, choix_patient, date_preparee,
// supprime_le) sans surcharger l'affichage en liste.
function RappelDetailModal({ rappel, onClose }) {
  if (!rappel) return null;
  const diag = diagnosticAppeler(rappel);
  const champs = [
    ["Patient", `${rappel.patient_prenom || ""} ${rappel.patient_nom || ""}`.trim() || "—"],
    ["Téléphone", rappel.patient_telephone || "—"],
    ["Mode de contact", rappel.mode_contact === "appel" ? "Appel (numéro fixe)" : "SMS"],
    ["Statut", <StatutBadge statut={rappel.statut} key="s"/>],
    ["Choix du patient", rappel.choix_patient ? (CHOIX_LABEL[rappel.choix_patient] || rappel.choix_patient) : "— (pas encore de réponse)"],
    ["Échecs d'envoi SMS consécutifs", rappel.sms_echecs_consecutifs ?? 0],
    ["Cycle", rappel.cycle_numero ?? "—"],
    ["Groupe", rappel.groupe_id ? "Oui" : "—"],
    ["Casier", rappel.case_code || "—"],
    ["Prochaine relance", formatJour(rappel.date_prochaine_relance)],
    ["Dernier SMS envoyé", rappel.date_dernier_sms_envoye ? formatDate(rappel.date_dernier_sms_envoye) : "Non envoyé"],
    ["Réponse du patient", rappel.date_reponse_patient ? formatDate(rappel.date_reponse_patient) : "Aucune réponse"],
    ["Dernier changement de statut", formatDate(rappel.updated_at)],
    ["Préparé le", rappel.date_preparee ? formatDate(rappel.date_preparee) : "—"],
    ["Créé le", formatDate(rappel.created_at)],
    ["Supprimé", rappel.supprime_le ? `Oui · ${formatDate(rappel.supprime_le)}` : "Non"],
  ];
  return (
    <div onClick={onClose} style={{ position:"fixed", inset:0, background:"rgba(2,6,23,0.7)", display:"flex", alignItems:"center", justifyContent:"center", zIndex:1000, padding:16 }}>
      <div onClick={(e)=>e.stopPropagation()} style={{ background:"#1e293b", border:"1px solid #334155", borderRadius:14, padding:"20px 22px", maxWidth:460, width:"100%", maxHeight:"85vh", overflowY:"auto" }}>
        <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", marginBottom:14 }}>
          <div style={{ fontWeight:800, fontSize:15, color:"#fff" }}>🔔 Détail du rappel</div>
          <button onClick={onClose} style={{ border:"none", background:"transparent", color:"#94a3b8", fontSize:18, cursor:"pointer", lineHeight:1 }}>✕</button>
        </div>
        {diag && (
          <div style={{ background:"#0f172a", border:`1px solid ${CAS_COLOR[diag.cas]}`, borderRadius:10, padding:"10px 12px", marginBottom:14 }}>
            <div style={{ fontWeight:800, fontSize:12.5, color:CAS_COLOR[diag.cas], marginBottom:4 }}>{diag.titre}</div>
            <div style={{ fontSize:12, color:"#cbd5e1", lineHeight:1.5 }}>{diag.detail}</div>
          </div>
        )}
        <div style={{ display:"flex", flexDirection:"column", gap:10 }}>
          {champs.map(([label, value]) => (
            <div key={label} style={{ display:"flex", justifyContent:"space-between", gap:12, fontSize:12.5 }}>
              <span style={{ color:"#64748b", flexShrink:0 }}>{label}</span>
              <span style={{ color:"#e2e8f0", textAlign:"right" }}>{value}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function RappelsMetricsAdmin({ adminToken } = {}) {
  const [data, setData]       = useState(null);
  const [quotas, setQuotas]   = useState([]);
  const [pharmacies, setPharmacies] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError]     = useState("");

  const [pharmaciePage, setPharmaciePage] = useState(1);
  const [pharmaciePageSize, setPharmaciePageSize] = useState(10);
  const [quotaPage, setQuotaPage] = useState(1);
  const [quotaPageSize, setQuotaPageSize] = useState(10);

  // Sélection pharmacie — pilote à la fois les répartitions (statut/choix) et
  // le tableau de détail des rappels, juste en dessous.
  const [pharmacieId, setPharmacieId] = useState("");
  const [rappelsDetail, setRappelsDetail] = useState([]);
  const [chargementDetail, setChargementDetail] = useState(false);
  const [erreurDetail, setErreurDetail] = useState("");
  const [detailPage, setDetailPage] = useState(1);
  const [detailPageSize, setDetailPageSize] = useState(10);
  const [rappelOuvert, setRappelOuvert] = useState(null);

  async function load() {
    setError("");
    try {
      const [{ data }, quotasRes, pharmaciesRes] = await Promise.all([
        callSecureDataAdmin("admin_rappels_metrics", {}, adminToken),
        callSecureDataAdmin("admin_sms_consommation", {}, adminToken),
        callSecureDataAdmin("admin_pharmacies", {}, adminToken),
      ]);
      setData(data);
      setQuotas(quotasRes.data || []);
      setPharmacies(pharmaciesRes.data || []);
      setPharmaciePage(1);
      setQuotaPage(1);
    } catch(e) {
      setError(e.message);
    }
    setLoading(false);
  }

  useEffect(() => {
    setLoading(true);
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!pharmacieId) { setRappelsDetail([]); setDetailPage(1); return; }
    setChargementDetail(true);
    setErreurDetail("");
    callSecureDataAdmin("admin_rappels_detail", { pharmacieId }, adminToken)
      .then(({ data }) => setRappelsDetail(data || []))
      .catch((e) => setErreurDetail(e.message))
      .finally(() => { setChargementDetail(false); setDetailPage(1); });
  }, [pharmacieId, adminToken]);

  // Répartitions par statut/choix (17/12/2026) — globales tant qu'aucune
  // pharmacie n'est choisie, recalculées depuis le détail déjà chargé sinon.
  const { parStatut, parChoix } = useMemo(() => {
    if (!pharmacieId) {
      return { parStatut: data?.global?.parStatut || {}, parChoix: data?.global?.parChoix || {} };
    }
    const statut = { en_attente:0, sms_envoye:0, a_appeler:0, a_traiter:0, prepare:0, termine:0 };
    const choix  = { tout_renouveler:0, rien:0, partiel:0 };
    for (const r of rappelsDetail) {
      if (r.statut in statut) statut[r.statut]++;
      if (r.choix_patient in choix) choix[r.choix_patient]++;
    }
    return { parStatut: statut, parChoix: choix };
  }, [pharmacieId, rappelsDetail, data]);

  if (loading) return <div style={{ textAlign:"center", padding:48, color:"#64748b" }}>⏳ Chargement…</div>;

  if (error) return (
    <div style={{ background:"#450a0a", border:"1px solid #7f1d1d", borderRadius:8, padding:"10px 14px", color:"#fca5a5", fontSize:13 }}>
      {error}
    </div>
  );

  const g = data?.global || {};
  const parPharmacie = data?.parPharmacie || [];
  const pharmaciePageCount = Math.max(1, Math.ceil(parPharmacie.length / pharmaciePageSize));
  const pharmacieCurrentPage = Math.min(pharmaciePage, pharmaciePageCount);
  const paginatedParPharmacie = parPharmacie.slice((pharmacieCurrentPage - 1) * pharmaciePageSize, pharmacieCurrentPage * pharmaciePageSize);
  const quotaPageCount = Math.max(1, Math.ceil(quotas.length / quotaPageSize));
  const quotaCurrentPage = Math.min(quotaPage, quotaPageCount);
  const paginatedQuotas = quotas.slice((quotaCurrentPage - 1) * quotaPageSize, quotaCurrentPage * quotaPageSize);
  const detailPageCount = Math.max(1, Math.ceil(rappelsDetail.length / detailPageSize));
  const detailCurrentPage = Math.min(detailPage, detailPageCount);
  const paginatedDetail = rappelsDetail.slice((detailCurrentPage - 1) * detailPageSize, detailCurrentPage * detailPageSize);

  const pharmacieSelectionnee = pharmacies.find(p => p.id === pharmacieId);

  const kpis = [
    { label: "SMS aujourd'hui",  value: g.smsJour, sub: "envois cycle auto",   icon: "📨", color: "#60a5fa" },
    { label: "SMS 7 jours",      value: g.sms7j,   sub: "tendance courte",     icon: "📈", color: "#60a5fa" },
    { label: "SMS 30 jours",     value: g.sms30j,  sub: "volume mensuel",      icon: "💸", color: "#fbbf24" },
    { label: "Rappels actifs",   value: g.rappelsActifs, sub: `sur ${g.rappelsTotal||0} au total`, icon: "🔔", color: "#a78bfa" },
    { label: "Taux de réponse",  value: `${g.tauxReponse||0}%`, sub: "patient / SMS envoyé (90j)", icon: "✅", color: "#4ade80" },
    { label: "Échecs d'envoi",   value: g.echecs90j, sub: "sur 90 jours",      icon: "⚠️", color: g.echecs90j > 0 ? "#f87171" : "#4ade80" },
    // @fix 26/09/2026 (métriques détaillées, demande titulaire)
    { label: "Renouvellement réel", value: `${g.tauxRenouvellement||0}%`, sub: "tout/partiel parmi les réponses", icon: "🔁", color: "#4ade80" },
    { label: "Liés à une ordonnance", value: g.avecOrdonnance||0, sub: `sur ${g.rappelsTotal||0} rappels`, icon: "📎", color: "#60a5fa" },
  ];

  return (
    <div>
      <div style={{ display:"flex", alignItems:"center", justifyContent:"space-between", marginBottom:16, flexWrap:"wrap", gap:10 }}>
        <div>
          <div style={{ fontWeight:800, fontSize:15, color:"#fff" }}>🔔 Rappels &amp; SMS</div>
          <div style={{ fontSize:11, color:"#64748b", marginTop:2 }}>SMS encore mocké — ce panneau suit le volume avant l'activation réelle, pour dimensionner le coût à venir.</div>
        </div>
        <button onClick={load} style={{ padding:"7px 14px", border:"1px solid #334155", borderRadius:8, background:"#1e293b", color:"#64748b", fontSize:12, cursor:"pointer", fontFamily:"inherit" }}>
          🔄 Actualiser
        </button>
      </div>

      <div style={{ display:"grid", gridTemplateColumns:"repeat(auto-fit,minmax(150px,1fr))", gap:12, marginBottom:24 }}>
        {kpis.map(k => (
          <div key={k.label} style={{ background:"#1e293b", border:"1px solid #334155", borderRadius:12, padding:"14px 16px" }}>
            <div style={{ fontSize:18, marginBottom:4 }}>{k.icon}</div>
            <div style={{ fontSize:22, fontWeight:900, color:k.color }}>{k.value ?? 0}</div>
            <div style={{ fontSize:10, color:"#64748b", fontWeight:700, textTransform:"uppercase", letterSpacing:0.5 }}>{k.label}</div>
            <div style={{ fontSize:10, color:"#475569" }}>{k.sub}</div>
          </div>
        ))}
      </div>

      {/* Sélecteur de pharmacie (17/12/2026) — placé au-dessus des deux
          répartitions pour qu'elles reflètent la pharmacie choisie, et non
          plus seulement le tableau de détail tout en bas. */}
      <div style={{ display:"flex", alignItems:"center", gap:10, marginBottom:14, flexWrap:"wrap" }}>
        <label style={{ fontSize:12, color:"#94a3b8", fontWeight:700, textTransform:"uppercase", letterSpacing:0.5 }}>Pharmacie</label>
        <select value={pharmacieId} onChange={(e)=>setPharmacieId(e.target.value)}
          style={{ padding:"8px 10px", borderRadius:8, border:"1px solid #334155", background:"#1e293b", color:"#e2e8f0", fontSize:13, maxWidth:320, fontFamily:"inherit" }}>
          <option value="">— Toutes les pharmacies —</option>
          {pharmacies.map((p) => <option key={p.id} value={p.id}>{p.nom}</option>)}
        </select>
        {pharmacieId && (
          <span style={{ fontSize:11.5, color:"#64748b" }}>Répartitions et détail filtrés sur <strong style={{ color:"#e2e8f0" }}>{pharmacieSelectionnee?.nom || "cette pharmacie"}</strong></span>
        )}
      </div>

      <div style={{ display:"grid", gridTemplateColumns:"repeat(auto-fit,minmax(220px,1fr))", gap:12, marginBottom:24 }}>
        <Breakdown title="Répartition par statut" counts={parStatut} labels={STATUT_LABEL} colors={STATUT_COLOR} />
        <Breakdown title="Répartition par choix patient" counts={parChoix} labels={CHOIX_LABEL_COURT} colors={CHOIX_COLOR} />
      </div>

      <div style={{ fontSize:12, fontWeight:700, color:"#94a3b8", marginBottom:10, textTransform:"uppercase", letterSpacing:0.5 }}>
        Consommation par pharmacie (90 derniers jours)
      </div>

      {parPharmacie.length === 0 && (
        <div style={{ textAlign:"center", padding:32, color:"#64748b", fontSize:13, background:"#1e293b", border:"1px solid #334155", borderRadius:12 }}>
          Aucun rappel actif ni envoi sur la période.
        </div>
      )}

      {parPharmacie.length > 0 && (
        <Table>
          <thead>
            <tr>
              <th style={th}>Pharmacie</th>
              <th style={th}>Plan</th>
              <th style={th}>Rappels actifs</th>
              <th style={th}>SMS 7j</th>
              <th style={th}>SMS 30j</th>
              <th style={th}>SMS 90j</th>
              <th style={th}>Dernier envoi</th>
            </tr>
          </thead>
          <tbody>
            {paginatedParPharmacie.map(p => (
              <tr key={p.pharmacieId} onClick={()=>setPharmacieId(p.pharmacieId)}
                style={{ cursor:"pointer", background: p.pharmacieId === pharmacieId ? "#243044" : "transparent" }}>
                <td style={td}>
                  <span style={{ display:"inline-flex", alignItems:"center", gap:8 }}>
                    <span style={{ width:22, height:22, borderRadius:6, background:p.couleur, display:"inline-flex", alignItems:"center", justifyContent:"center", fontSize:11, flexShrink:0 }}>💊</span>
                    <span style={{ fontWeight:700, color:"#fff" }}>{p.nom}</span>
                  </span>
                </td>
                <td style={td}><span style={{ fontSize:10.5, fontWeight:700, padding:"2px 8px", borderRadius:20, background:"#334155", color:"#94a3b8" }}>{PLAN_LABEL[p.plan] || p.plan}</span></td>
                <td style={td}>{p.rappelsActifs}</td>
                <td style={{...td, color:"#60a5fa", fontWeight:700}}>{p.sms7j}</td>
                <td style={{...td, color:"#fbbf24", fontWeight:700}}>{p.sms30j}</td>
                <td style={{...td, fontWeight:700}}>{p.sms90j}</td>
                <td style={td}>{p.dernierEnvoi ? formatDate(p.dernierEnvoi) : "—"}</td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
      <PaginationControls page={pharmacieCurrentPage} setPage={setPharmaciePage} pageCount={pharmaciePageCount} totalCount={parPharmacie.length} itemLabel="pharmacie"
        pageSize={pharmaciePageSize} onPageSizeChange={(n)=>{ setPharmaciePageSize(n); setPharmaciePage(1); }}/>

      <div style={{ fontSize:12, fontWeight:700, color:"#94a3b8", margin:"24px 0 10px", textTransform:"uppercase", letterSpacing:0.5 }}>
        Quota SMS mensuel — plan Performance (200 inclus + packs de 100 à 10 € TTC)
      </div>

      {quotas.length === 0 && (
        <div style={{ textAlign:"center", padding:32, color:"#64748b", fontSize:13, background:"#1e293b", border:"1px solid #334155", borderRadius:12 }}>
          Aucune pharmacie Performance n'a encore envoyé de SMS ce mois-ci.
        </div>
      )}

      {quotas.length > 0 && (
        <Table>
          <thead>
            <tr>
              <th style={th}>Pharmacie</th>
              <th style={th}>SMS envoyés / quota</th>
              <th style={th}>Progression</th>
              <th style={th}>Packs achetés</th>
              <th style={th}>Statut</th>
            </tr>
          </thead>
          <tbody>
            {paginatedQuotas.map(q => {
              const pct = q.quotaTotal > 0 ? Math.min(100, Math.round((q.smsEnvoyesMoisCourant / q.quotaTotal) * 100)) : 0;
              const overQuota = q.depassement > 0;
              return (
                <tr key={q.pharmacieId} onClick={()=>setPharmacieId(q.pharmacieId)}
                  style={{ cursor:"pointer", background: q.pharmacieId === pharmacieId ? "#243044" : "transparent" }}>
                  <td style={td}><span style={{ fontWeight:700, color:"#fff" }}>{q.nom}</span></td>
                  <td style={{...td, fontWeight:700, color: overQuota ? "#f87171" : "#4ade80"}}>{q.smsEnvoyesMoisCourant} / {q.quotaTotal}</td>
                  <td style={td}>
                    <div style={{ height:6, borderRadius:20, background:"#334155", overflow:"hidden", width:120 }}>
                      <div style={{ height:"100%", width:`${pct}%`, background: overQuota ? "#f87171" : "#4ade80", borderRadius:20 }} />
                    </div>
                  </td>
                  <td style={td}>{q.packsAchetesMoisCourant > 0 ? `${q.packsAchetesMoisCourant / 100} pack${q.packsAchetesMoisCourant > 100 ? "s" : ""}` : "—"}</td>
                  <td style={td}>
                    {overQuota
                      ? <span style={{ color:"#f87171", fontWeight:700 }}>{q.depassement} SMS au-delà du quota</span>
                      : <span style={{ color:"#4ade80" }}>{q.quotaRestant} SMS restants</span>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </Table>
      )}
      <PaginationControls page={quotaCurrentPage} setPage={setQuotaPage} pageCount={quotaPageCount} totalCount={quotas.length} itemLabel="pharmacie"
        pageSize={quotaPageSize} onPageSizeChange={(n)=>{ setQuotaPageSize(n); setQuotaPage(1); }}/>

      <div style={{ fontSize:12, fontWeight:700, color:"#94a3b8", margin:"24px 0 10px", textTransform:"uppercase", letterSpacing:0.5 }}>
        Détail des rappels{pharmacieSelectionnee ? ` — ${pharmacieSelectionnee.nom}` : ""}
      </div>

      {!pharmacieId && (
        <div style={{ textAlign:"center", padding:32, color:"#64748b", fontSize:13, background:"#1e293b", border:"1px solid #334155", borderRadius:12 }}>
          Choisis une pharmacie ci-dessus (ou clique une ligne d'un des tableaux) pour voir le détail de ses rappels.
        </div>
      )}
      {pharmacieId && erreurDetail && (
        <div style={{ background:"#450a0a", border:"1px solid #7f1d1d", borderRadius:8, padding:"10px 14px", color:"#fca5a5", fontSize:13 }}>{erreurDetail}</div>
      )}
      {pharmacieId && chargementDetail && (
        <div style={{ textAlign:"center", padding:24, color:"#64748b", fontSize:13 }}>Chargement…</div>
      )}
      {pharmacieId && !chargementDetail && !erreurDetail && rappelsDetail.length === 0 && (
        <div style={{ textAlign:"center", padding:32, color:"#64748b", fontSize:13, background:"#1e293b", border:"1px solid #334155", borderRadius:12 }}>
          Aucun rappel pour cette pharmacie.
        </div>
      )}
      {pharmacieId && !chargementDetail && rappelsDetail.length > 0 && (
        <>
          <Table>
            <thead>
              <tr>
                <th style={th}>Patient</th>
                <th style={th}>Téléphone</th>
                <th style={th}>Statut</th>
                <th style={th}>Prochain envoi</th>
                <th style={th}>SMS envoyé</th>
                <th style={th}>Groupe</th>
                <th style={th}>Casier</th>
                <th style={th}>Cycle</th>
                <th style={th}>Créé le</th>
              </tr>
            </thead>
            <tbody>
              {paginatedDetail.map((r) => (
                <tr key={r.id} onClick={()=>setRappelOuvert(r)} style={{ opacity: r.supprime_le ? 0.5 : 1, cursor:"pointer" }}>
                  <td style={td}>{r.patient_prenom} {r.patient_nom}{r.supprime_le ? " (supprimé)" : ""}</td>
                  <td style={td}>{r.patient_telephone}</td>
                  <td style={td}>
                    <StatutBadge statut={r.statut}/>
                    {r.statut === "a_appeler" && (()=>{ const d = diagnosticAppeler(r); return d ? (
                      <span style={{ marginLeft:6, fontSize:10.5, fontWeight:700, color:CAS_COLOR[d.cas] }}>Cas {d.cas}</span>
                    ) : null; })()}
                  </td>
                  <td style={td}>{r.statut === "en_attente" ? formatJour(r.date_prochaine_relance) : "—"}</td>
                  <td style={td}>{r.date_dernier_sms_envoye ? `Oui · ${formatDate(r.date_dernier_sms_envoye)}` : "Non"}</td>
                  <td style={td}>{r.groupe_id ? "Oui" : "—"}</td>
                  <td style={td}>{r.case_code || "—"}</td>
                  <td style={td}>{r.cycle_numero ?? "—"}</td>
                  <td style={td}>{formatDate(r.created_at)}</td>
                </tr>
              ))}
            </tbody>
          </Table>
          <PaginationControls page={detailCurrentPage} setPage={setDetailPage} pageCount={detailPageCount} totalCount={rappelsDetail.length} itemLabel="rappel"
            pageSize={detailPageSize} onPageSizeChange={(n)=>{ setDetailPageSize(n); setDetailPage(1); }}/>
        </>
      )}

      <RappelDetailModal rappel={rappelOuvert} onClose={()=>setRappelOuvert(null)} />
    </div>
  );
}

export { RappelsMetricsAdmin };
