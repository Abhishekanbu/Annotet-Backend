from api.schema import APIResponseModel, IssuesCountNGroup
from api.db_pool import DatabasePool
from psycopg2.extras import RealDictCursor

class SilverfortSQLAdapter:
    """Adapter for querying Silverfort alerts and auth logs."""
    
    def query_data(self, table_type='alerts', severity=None, status=None, category=None, 
                   alert_type=None, auth_status=None, mfa_used=None, risk_score_min=None, 
                   risk_score_max=None, location=None, limit=100):
        """
        Query Silverfort data from sf_alerts or sf_auth_logs tables.
        
        Args:
            table_type: 'alerts' or 'auth_logs'
            severity: Filter by severity (HIGH, MEDIUM, LOW) - alerts only
            status: Filter by status (Open, Acknowledged, Resolved) - alerts only
            category: Filter by category - alerts only
            alert_type: Filter by alert type - alerts only
            auth_status: Filter by auth status (Success, Failed) - auth_logs only
            mfa_used: Filter by MFA usage (true/false) - auth_logs only
            risk_score_min: Minimum risk score - auth_logs only
            risk_score_max: Maximum risk score - auth_logs only
            location: Filter by location - auth_logs only
            limit: Maximum number of records to return
        """
        pool = DatabasePool.get_instance()
        
        if table_type == 'alerts':
            query = "SELECT * FROM sf_alerts WHERE 1=1"
            params = []
            
            if severity:
                query += " AND severity = %s"
                params.append(severity.upper())
            
            if status:
                query += " AND status = %s"
                params.append(status)
            
            if category:
                query += " AND category ILIKE %s"
                params.append(f"%{category}%")
            
            if alert_type:
                query += " AND alert_type ILIKE %s"
                params.append(f"%{alert_type}%")
            
            query += " ORDER BY timestamp DESC LIMIT %s"
            params.append(limit)
            
        else:  # auth_logs
            query = "SELECT * FROM sf_auth_logs WHERE 1=1"
            params = []
            
            if auth_status:
                query += " AND auth_status = %s"
                params.append(auth_status)
            
            if mfa_used is not None:
                query += " AND mfa_used = %s"
                params.append(mfa_used)
            
            if risk_score_min is not None:
                query += " AND risk_score >= %s"
                params.append(risk_score_min)
            
            if risk_score_max is not None:
                query += " AND risk_score <= %s"
                params.append(risk_score_max)
            
            if location:
                query += " AND location ILIKE %s"
                params.append(f"%{location}%")
            
            query += " ORDER BY timestamp DESC LIMIT %s"
            params.append(limit)
        
        with pool.get_connection() as conn:
            cursor = conn.cursor(cursor_factory=RealDictCursor)
            cursor.execute(query, params)
            results = cursor.fetchall()
            cursor.close()
        
        return APIResponseModel(
            status='success',
            projectName_fromUser='all',
            projectsData={
                'format': 'table',
                'headers': list(results[0].keys()) if results else [],
                'rows': [dict(r) for r in results]
            },
            totalProjectCount=len(results),
            issueCount=IssuesCountNGroup(
                total_count_dict={'total': len(results)},
                project_level_counts={}
            )
        )
