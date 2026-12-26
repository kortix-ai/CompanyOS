Faster agent settings and session lists

Faster agent settings and session lists

### New
- No new features in this release.

### Improved
- Agent settings loads less JavaScript when you open it. (#15144)
- Overlapping workspace session-list requests share their reads, reducing duplicate API work. (#15143)
- Turn streaming reads the sandbox and session together, avoiding a separate database query per frame. (#15147)

### Fixed
- The gateway remembers refused ChatGPT logins without hashing credentials. (#15141)

### Security
- No separate security changes in this release.

### Internal
- Set the development version target to 0.18.30 after 0.18.29. (e026e01)
