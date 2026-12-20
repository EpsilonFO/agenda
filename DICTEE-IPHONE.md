# Dicter à Josiane depuis un widget iPhone

Un toucher lance la dictée Apple. Après une pause, le raccourci envoie le texte à Josiane et affiche sa réponse. Chaque dictée démarre une nouvelle conversation dans l’historique de Josiane. Recharge l’agenda s’il était déjà ouvert pour la voir. Tu peux reprendre la discussion dans l’app.

## 1. Activer la dictée sur le serveur

Utilise l’adresse HTTPS de ton agenda accessible depuis l’iPhone. Sur l’iPhone, localhost désigne le téléphone. Si ton agenda tourne sur ton PC, celui-ci doit rester allumé et joignable.

Génère un secret dans un terminal avec `openssl rand -hex 32`. Dans le fichier `.env.local` du serveur qui héberge l’agenda ou ses variables de déploiement, ajoute cette ligne en remplaçant la valeur par les 64 caractères générés.

```dotenv
JOSIANE_SHORTCUT_TOKEN=ton_secret
```

Redémarre ou redéploie l’agenda. Garde ce secret privé. Il autorise toutes les actions de Josiane, y compris les suppressions et les invitations. Ne partage jamais le raccourci configuré. Pour révoquer l’accès, retire la variable et redémarre le serveur.

## 2. Créer le raccourci

Sur l’iPhone, ouvre **Raccourcis**, touche **+**, nomme le raccourci **Dicter à Josiane** et ajoute dans l’ordre les trois actions suivantes.

1. **Dicter du texte**. Choisis le français et l’arrêt après une pause.
2. **Obtenir le contenu de l’URL**. Remplace la variable automatique du champ URL par `https://ton-agenda.example/api/josiane/dictee` avec ton propre domaine. Déplie les options.
   - Sélectionne la méthode **POST**.
   - Dans **En-têtes**, ajoute la clé `Authorization` et la valeur `Bearer ton_secret`. Conserve l’espace après Bearer et remplace ton_secret par le même secret que sur le serveur.
   - Dans **Corps de la requête**, choisis **JSON**. Ajoute un champ de type **Texte** avec la clé `text`. Pour sa valeur, sélectionne la variable **Texte dicté** de la première action.
3. **Afficher le résultat**. Sélectionne la sortie de l’action précédente.

Exécute le raccourci une première fois et accepte les demandes d’accès à la dictée et au domaine de ton agenda. Essaie « Qu’est-ce que j’ai demain matin ? ». Si tu veux vérifier la transcription avant l’envoi, ajoute une action **Demander une entrée** après la dictée avec le texte dicté comme valeur par défaut et utilise sa sortie pour le champ `text`.

## 3. Ajouter le widget

Fais un appui long sur l’écran d’accueil, puis choisis **Modifier → Ajouter un widget → Raccourcis**. Ajoute le petit widget, fais un appui long dessus et sélectionne **Modifier le widget → Dicter à Josiane**. Les intitulés varient selon la version d’iOS.

Si la réponse tarde ou si le raccourci expire, vérifie l’agenda avant de répéter ta demande pour éviter un doublon.
