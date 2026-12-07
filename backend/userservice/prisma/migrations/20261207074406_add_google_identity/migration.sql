-- Add an optional stable Google account identifier without altering existing users.
ALTER TABLE "users" ADD COLUMN "googleId" VARCHAR(255);

CREATE UNIQUE INDEX "users_googleId_key" ON "users"("googleId");
