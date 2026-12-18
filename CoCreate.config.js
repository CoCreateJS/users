module.exports = {
    "organizationId": "",
    "key": "",
    "host": "",
    "sources": [
        {
            "array": "files",
            "object": {
                "name": "index.html",
                "path": "/docs/users",
                "pathname": "/docs/users/index.html",
                "src": "{{./docs/index.html}}",
                "host": [
                    "*"
                ],
                "directory": "users",
                "content-type": "{{content-type}}",
                "public": "true"
            }
        }
    ]
};