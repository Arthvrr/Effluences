# effluences

Trouve les postes libres dans **toutes** les bibliothèques Unipd de Padoue en même temps.
Tu choisis les jours, la plage horaire, la durée minimale, le nombre de personnes et les biblis : l'app interroge Affluences pour chaque salle et te donne des liens directs vers le bon poste, au bon jour et à la bonne heure.

Le site est **100 % statique** : la recherche tourne dans le navigateur, qui appelle directement l'API Affluences. Pas de backend à héberger.

## Lancer en local

Node 18 ou plus récent, aucune dépendance :

```bash
npm start
```

Puis ouvre http://localhost:3000 (le port se change avec la variable `PORT`). N'importe quel serveur statique sur `public/` fait aussi l'affaire.

## Mettre en ligne sur GitHub Pages

1. Crée un dépôt GitHub (public pour GitHub Pages gratuit) et pousse ce dossier sur la branche `main` ou `master`.
2. Sur GitHub : **Settings → Pages → Build and deployment → Source : GitHub Actions** (pas « Deploy from a branch », sinon GitHub cherche un `index.html` à la racine du dépôt).
3. Le workflow `.github/workflows/pages.yml` publie `public/` à chaque push. L'app est alors à l'adresse `https://<pseudo>.github.io/<nom-du-dépôt>/`.

## Fichiers

- `public/index.html` : la page (barre de recherche, calendrier, résultats). Les filtres sont dans l'URL, donc partageables.
- `public/effluences.js` : le moteur. Il appelle Affluences (6 requêtes en parallèle au maximum), garde un cache (salles : 1 h dans `localStorage`, créneaux : 3 min) et calcule les plages libres. Il affiche les biblis au fur et à mesure qu'elles répondent.
- `public/libraries.json` : la liste des biblis (slug + UUID Affluences). Pour en ajouter une, ouvre sa page sur affluences.com : l'UUID se trouve dans le code source de la page, sous la forme `"id":"…","slug":"<slug>"`.
- `server.js` : un mini serveur statique pour le développement local.

Fonctions : recherche multi-biblis avec liens directs vers un poste, bouton « ⚡ Maintenant » (de maintenant jusqu'à la fermeture), mode groupe (N postes libres en même temps dans la même salle), vérification des horaires réels avant de chercher, carte en direct (taux d'occupation, prévisions, horaires), biblis favorites et recherches récentes (gardées dans le `localStorage` du navigateur, sans compte), partage WhatsApp / Telegram, interface en français, anglais et italien, thème clair/sombre.

C'est aussi une **PWA** installable sur téléphone (`manifest.webmanifest`, `sw.js`, icônes dans `public/icons/`) : l'app s'ouvre hors ligne et réaffiche la dernière recherche.

## API Affluences utilisée (non officielle)

- `GET https://reservation.affluences.com/api/sites/{uuid}/infos` : les salles (« types ») d'une biblio.
- `GET https://reservation.affluences.com/api/resources/{uuid}/available?date=YYYY-MM-DD&type={type}` : les postes d'une salle avec leurs créneaux de 30 min (`hours[].state`, `places_available`).

Carte en direct : le widget officiel « WebAPI » d'Affluences, que la bibliothèque de l'université intègre sur ses pages (biblio.unipd.it) avec un token public par biblio. Il est fait pour être utilisé depuis d'autres sites :
- `GET https://webapi.affluences.com/api/fillRate?token={token}&lang=fr` : taux d'occupation (`progress`) et statut (« Ferme à 23h00 »).
- `GET https://webapi.affluences.com/api/timetable?token={token}&offset=0&index=0&days_number=7&lang=fr` : horaires de la semaine.
Les tokens et les coordonnées sont dans `public/libraries.json`. Le fond de carte vient d'OpenStreetMap (Leaflet).

Liens directs vers un poste, sur le site Affluences (ce sont les paramètres que lit leur page) :
`https://affluences.com/fr/sites/{slug}/reservation?type={type}&date=YYYY-MM-DD&hour=HH:MM&durationMinutes={min}&capacity={personnes}&resource={id_du_poste}`.
`durationMinutes` est plafonné à la durée max d'une réservation (`time_slot_count × granularity`, souvent 4 h). Une valeur invalide est simplement ignorée par la page.

C'est l'API qu'utilise le site affluences.com lui-même, pas une API publique documentée : elle peut changer sans prévenir. Aujourd'hui elle accepte les appels venant d'autres sites (CORS ouvert). Si ça change, il suffira de faire pointer `API` dans `public/effluences.js` vers un petit proxy (par exemple un Cloudflare Worker) qui relaie les mêmes URL. L'app ne fait que lire : la réservation se fait sur Affluences.
