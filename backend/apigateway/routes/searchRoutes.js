// Forwards search requests. Search is public, but only admins may rebuild the index.
module.exports =
  ({ authorizeAdmin, searchProxy }) =>
  (req, res, next) => {
    if (
      req.method === 'GET' &&
      (/^\/api\/v1\/search\/(locations|stations|trains)\/?$/.test(req.path) ||
        /^\/api\/v1\/search\/trains\/\d{1,10}\/?$/.test(req.path))
    ) {
      return searchProxy.middleware(req, res);
    }

    if (req.method === 'POST' && /^\/api\/v1\/search\/reindex\/?$/.test(req.path)) {
      return authorizeAdmin(req, res, () => searchProxy.middleware(req, res));
    }

    return next();
  };
