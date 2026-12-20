// Un fichier dont l'import lève : vitest le marque en échec à la collecte et
// n'appelle aucun de ses crochets.
throw new Error('PROFILE_LIFETIME_BROKEN_IMPORT');
