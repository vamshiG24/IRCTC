module.exports =
  ({ authenticate, userProxy }) =>
  (req, res, next) =>
    authenticate(req, res, async () => {
      try {
        const authorization = await userProxy.authorization(req);
        if (authorization.status === 401) {
          return res.status(401).json({ error: { message: 'Account is no longer authorized' } });
        }

        if (authorization.status !== 200) {
          return res
            .status(503)
            .json({ error: { message: 'Admin authorization is temporarily unavailable' } });
        }

        let identity;
        try {
          identity = JSON.parse(authorization.body.toString('utf8'));
        } catch {
          throw new Error('Invalid authorization response');
        }

        if (identity.userId !== req.auth.userId || !['USER', 'ADMIN'].includes(identity.role)) {
          throw new Error('Invalid authorization identity');
        }

        if (identity.role !== 'ADMIN') {
          return res.status(403).json({ error: { message: 'Admin access is required' } });
        }

        req.auth.role = 'ADMIN';
        return next();
      } catch {
        return res
          .status(503)
          .json({ error: { message: 'Admin authorization is temporarily unavailable' } });
      }
    });
