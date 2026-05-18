from api.schema import APIResponseModel, IssuesCountNGroup
from api.db_pool import DatabasePool
from psycopg2.extras import RealDictCursor

class DatadogSQLAdapter:
    """Adapter for querying DataDog logs from datadog_logs table."""
    
    def query_logs(self, service_name=None, log_level=None, environment=None, error_type=None, limit=100):
        """Query DataDog logs with optional filters."""
        pool = DatabasePool.get_instance()
        
        query = "SELECT * FROM datadog_logs WHERE 1=1"
        params = []
        
        if service_name:
            query += " AND service_name ILIKE %s"
            params.append(f"%{service_name}%")
        
        if log_level:
            query += " AND log_level = %s"
            params.append(log_level.upper())
        
        if environment:
            query += " AND environment = %s"
            params.append(environment.lower())
        
        if error_type:
            query += " AND error_type ILIKE %s"
            params.append(f"%{error_type}%")
        
        query += " ORDER BY log_timestamp DESC LIMIT %s"
        params.append(limit)
        
        with pool.get_connection() as conn:
            cursor = conn.cursor(cursor_factory=RealDictCursor)
            cursor.execute(query, params)
            results = cursor.fetchall()
            cursor.close()
        
        # Return in table format for charts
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
